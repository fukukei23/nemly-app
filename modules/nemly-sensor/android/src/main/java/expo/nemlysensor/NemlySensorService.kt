package expo.nemlysensor

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.net.Uri
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

/**
 * センサー計測の ForegroundService（spec §2/§3/§5/§6・health型）
 *
 * 4状態（Mode）: MANUAL_OFF / MONITOR（自動検知待機）/ RECORDING_AUTO / RECORDING_MANUAL
 * MONITOR/RECORDING_AUTO 中は 10秒窓を AutoTrackController へ流し・Decision で状態遷移する。
 *
 * 契約:
 * - RECORDING 中は 10秒窓の振幅をネイティブ専用DBへ逐次書込（JS は計測中に触らない）
 * - 破棄（Decision.DISCARD）時は samples+native_sessions を削除・テレメトリのみ残す
 * - START_STICKY + retry 上限（3回超過で failed・immutable・自動再試行なし）
 * - センサー無し・startForeground 失敗は非サポート状態として明示（握り潰さない）
 */
class NemlySensorService : Service(), SensorEventListener {
  private lateinit var sensorManager: SensorManager
  private val finishing = AtomicBoolean(false)
  private var sessionId: String = ""
  private var sessionStartMs: Long = 0
  private var currentOrigin = "manual"
  private var windowStartEpochMs: Long = 0
  private val lpf = DoubleArray(3)
  private var lpfInit = false
  private val events = mutableListOf<RawEvent>()
  private var wakeLock: PowerManager.WakeLock? = null
  private val timerHandler = Handler(Looper.getMainLooper())
  private var autoStopRunnable: Runnable? = null

  private var mode = Mode.MANUAL_OFF
  private var monitoringActive = false
  private lateinit var controller: AutoTrackController
  private lateinit var telemetry: AutoTrackTelemetry
  private lateinit var params: AutoTrackParams
  private var powerManager: PowerManager? = null

  enum class Mode { MANUAL_OFF, MONITOR, RECORDING_AUTO, RECORDING_MANUAL }

  companion object {
    const val CHANNEL_ID = "nemly_recording"
    const val NOTIFICATION_ID = 1
    const val MAX_RETRIES = 3
    const val ACTION_STOP = "expo.nemlysensor.ACTION_STOP"
    const val ACTION_START_WITH_TIMER = "expo.nemlysensor.ACTION_START_WITH_TIMER"
    const val ACTION_MONITOR_START = "expo.nemlysensor.ACTION_MONITOR_START"
    const val EXTRA_DURATION_MINUTES = "duration_minutes"
    const val EXTRA_STOP_REASON = "stop_reason"
    const val PREF_AUTOTRACK_NAME = "auto_track_state"
    // 窓静止しきい値（LPF差分振幅 m/s²・暫定初期値・Phase 2校正対象）
    const val STILL_AMPLITUDE_THRESHOLD = 0.05
    // MLR r2 GLM#1: インスタンスフィールドだと START_STICKY 再生成で上限が無効になるため静的にする
    //（プロセス死亡時はリセット=新規計測扱いが妥当・プロセス生存中の再生成では上限を維持）
    // MLR r3 GLM#3: Module の startRecording で新規セッション開始時にリセットするため外部代入を許可
    var retryCount = 0
    var isRunning = false
      private set
    var lastStatus = "idle"
      private set
    var lastSessionId = ""
      private set

    /** 現在のMode（Task 11 UIの状態バッジ・getStatus から読む） */
    @Volatile
    var currentMode = Mode.MANUAL_OFF.name
      private set

    /** 静観モード中か（UIの「一時抑制中」バッジ・getStatus から読む） */
    @Volatile
    var isObserverMode = false
      private set

    /** 静観フラグの静的反映（handleDecision の ENTER/EXIT/REVIVE から呼ぶ） */
    fun publishObserver(v: Boolean) { isObserverMode = v }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
    val prefs = getSharedPreferences(PREF_AUTOTRACK_NAME, Context.MODE_PRIVATE)
    params = AutoTrackParams.load { key, def -> prefs.getInt(key, def) }
    controller = AutoTrackController(params) { System.currentTimeMillis() }
    telemetry = AutoTrackTelemetry(FileTelemetrySink(), 5_000_000L)
    restoreMode()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      cancelAutoStopTimer()
      stopRecording(intent.getStringExtra(EXTRA_STOP_REASON) ?: "user_stop")
      return START_NOT_STICKY
    }
    if (intent?.action == ACTION_MONITOR_START) {
      startMonitoring()
      return START_STICKY
    }
    if (intent == null) {
      // START_STICKY 再配信: onCreate の restoreMode で RECORDING は MONITOR 降格済み
      if (mode == Mode.MONITOR) {
        startMonitoring()
        return START_STICKY
      }
      if (mode == Mode.MANUAL_OFF) return START_NOT_STICKY
    }
    if (isRunning) return START_STICKY

    startRecordingInternal("manual")
    // 機能C: タイマー付き開始（昼寝ショートカット）・FGS 生存中のみ有効（計測中は FGS 常駐前提）
    if (intent?.action == ACTION_START_WITH_TIMER) {
      val minutes = intent.getLongExtra(EXTRA_DURATION_MINUTES, 0L)
      if (minutes > 0) {
        scheduleAutoStop(minutes * 60_000L)
      }
    }
    return START_STICKY
  }

  // ---- Mode 管理 ----

  private fun persistMode() {
    currentMode = mode.name
    getSharedPreferences(PREF_AUTOTRACK_NAME, Context.MODE_PRIVATE)
      .edit().putString("mode", mode.name).apply()
  }

  private fun restoreMode() {
    val prefs = getSharedPreferences(PREF_AUTOTRACK_NAME, Context.MODE_PRIVATE)
    if (!prefs.getBoolean("auto_track_enabled", true)) {
      mode = Mode.MANUAL_OFF
      persistMode()
      return
    }
    val saved = prefs.getString("mode", Mode.MANUAL_OFF.name) ?: Mode.MANUAL_OFF.name
    mode = try { Mode.valueOf(saved) } catch (e: IllegalArgumentException) { Mode.MANUAL_OFF }
    // RECORDING は sessionId がプロセス死亡で失われ再開不能 → MONITOR へ降格
    //（データゼロ夜率KPI優先: 待機は維持する）
    if (mode == Mode.RECORDING_AUTO || mode == Mode.RECORDING_MANUAL) mode = Mode.MONITOR
  }

  // ---- 監視・記録の開始/停止 ----

  /** センサー監視の共通セットアップ（MONITOR/RECORDING とも使用・既に監視中なら何もしない） */
  private fun ensureMonitoring(): Boolean {
    if (monitoringActive) return true
    sensorManager = getSystemService(Context.SENSOR_SERVICE) as SensorManager
    val sensor = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
    if (sensor == null) {
      // 非サポート状態として明示（spec §6・握り潰さない）
      lastStatus = "failed_no_sensor"
      startForegroundCompat("Nemly 計測不可（加速度センサー無し）")
      stopSelf()
      return false
    }
    finishing.set(false)
    // CPU suspend 防止（2026-10-29 昼寝実測: 画面OFFでセンサー配信が停止し欠損窓383/901）
    // Sleep as Android 等の定番手法・上限10時間の安全弁つき
    wakeLock = (getSystemService(Context.POWER_SERVICE) as PowerManager)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nemly:sensorRecording")
    wakeLock?.acquire(10 * 60 * 60 * 1000L)
    // 2026-10-29 校正: GAME実効3.5Hz→UI（公称60Hz）で実測確認・FASTESTはMLR r1でバッテリー/JS飽和指摘により不採用
    sensorManager.registerListener(this, sensor, SensorManager.SENSOR_DELAY_UI)
    monitoringActive = true
    return true
  }

  /** MONITOR へ遷移（自動検知待機・DB書込なし） */
  private fun startMonitoring() {
    val prefs = getSharedPreferences(PREF_AUTOTRACK_NAME, Context.MODE_PRIVATE)
    if (!prefs.getBoolean("auto_track_enabled", true)) return
    if (!ensureMonitoring()) return
    mode = Mode.MONITOR
    persistMode()
    controller.setManualRecording(false)
    startForegroundCompat(notifyText("Nemly 自動記録待機中"))
    lastStatus = "monitor"
    Log.i(TAG, "monitor started")
  }

  private fun startRecordingInternal(origin: String) {
    if (!ensureMonitoring()) return
    finishing.set(false)
    currentOrigin = origin
    sessionId = "s-" + System.currentTimeMillis()
    lastSessionId = sessionId
    sessionStartMs = System.currentTimeMillis()
    windowStartEpochMs = System.currentTimeMillis()
    lpfInit = false
    SensorDbHelper.get(this).startSession(sessionId, windowStartEpochMs, origin)
    mode = if (origin == "auto") Mode.RECORDING_AUTO else Mode.RECORDING_MANUAL
    persistMode()
    controller.setManualRecording(origin != "auto")
    startForegroundCompat(notifyText(if (origin == "auto") "Nemly 自動記録中" else "Nemly 計測中"))
    isRunning = true
    lastStatus = "recording:$sessionId"
    Log.i(TAG, "recording started: $sessionId origin=$origin")
  }

  /** ACTION_STOP 経路（手動停止・タイマー自動停止）・RECORDING でなければ状態のみ調整 */
  private fun stopRecording(reason: String) {
    if (mode == Mode.RECORDING_MANUAL || mode == Mode.RECORDING_AUTO) {
      commitSession(reason)
      if (mode == Mode.RECORDING_AUTO) controller.notifyAutoStoppedByWake(System.currentTimeMillis())
      // 手動保存もゼロ夜評価の材料にする（fail条件6・保存が1件でもあればゼロ夜でない）
      controller.notifySessionSaved()
      controller.setManualRecording(false)
      mode = Mode.MONITOR
      persistMode()
      // MLR r1 GLM指摘: isRunning を false に戻さないと onStartCommand の
      // `if (isRunning) return START_STICKY` で以後の開始要求が握り潰される
      isRunning = false
    }
    val prefs = getSharedPreferences(PREF_AUTOTRACK_NAME, Context.MODE_PRIVATE)
    if (prefs.getBoolean("auto_track_enabled", true) && monitoringActive) {
      // MONITOR へ降格（待機継続）
      startForegroundCompat(notifyText("Nemly 自動記録待機中"))
      lastStatus = "monitor"
    } else {
      // 自動記録無効: 従来どおり完全停止
      teardownMonitoring()
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
    }
  }

  /** 自動停止（起床検知）・origin=auto のまま DB へコミット（notifyAutoStoppedByWake は onWindow 内 STOP 経路で呼ばれるためここでは呼ばない・MLR r2 GLM指摘の二重通知解消） */
  private fun stopAutoSession(reason: String) {
    commitSession("auto_$reason")
    // MLR r3 GLM指摘: r1修正（stopRecording）と同型の適用漏れ・
    // isRunning 残存で onStartCommand の `if (isRunning) return START_STICKY` が次の開始要求を握り潰す
    isRunning = false
    mode = Mode.MONITOR
    persistMode()
    controller.setManualRecording(false)
    startForegroundCompat(notifyText("Nemly 自動記録待機中"))
    lastStatus = "finished:$sessionId"
  }

  /** 自動記録の破棄（spec §5・samples+native_sessions を削除・テレメトリのみ残す・notifyAutoEnded は onWindow 内 DISCARD 経路で呼ばれるためここでは呼ばない・MLR r2 GLM指摘の二重通知解消） */
  private fun discardAutoSession() {
    SensorDbHelper.get(this).discardSession(sessionId)
    telemetry.logDiscard(sessionStartMs, listOf(), listOf())
    // MLR r3 GLM指摘: r1修正と同型の適用漏れ（isRunning 残存で開始要求が握り潰される）
    isRunning = false
    mode = Mode.MONITOR
    persistMode()
    startForegroundCompat(notifyText("Nemly 自動記録待機中"))
    lastStatus = "discarded:$sessionId"
    Log.i(TAG, "auto session discarded: $sessionId")
  }

  private fun handleDecision(d: Decision) {
    when (d) {
      Decision.START -> {
        startRecordingInternal("auto")
        controller.notifyAutoStarted(System.currentTimeMillis())
      }
      Decision.DISCARD -> discardAutoSession()
      Decision.STOP -> stopAutoSession("wake")
      Decision.ENTER_OBSERVER -> {
        publishObserver(true)
        startForegroundCompat(notifyText("Nemly 自動検知 一時抑制中"))
      }
      Decision.EXIT_OBSERVER -> {
        publishObserver(false)
        startForegroundCompat(notifyText("Nemly 自動記録待機中"))
      }
      Decision.REVIVE -> {
        publishObserver(false)
        startForegroundCompat(notifyText("Nemly 自動記録待機中"))
      }
      Decision.NONE -> {}
    }
  }

  /** spec §9: 電池最適化の未除外時に通知文言へ警告を付ける */
  private fun notifyText(base: String): String {
    val pm = powerManager ?: return base
    return if (!pm.isIgnoringBatteryOptimizations(packageName)) {
      "$base（⚠ 電池最適化の対象外に設定してください）"
    } else base
  }

  private fun exemptionIntent(): PendingIntent? {
    val i = Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
      .setData(Uri.parse("package:$packageName"))
    return try {
      PendingIntent.getActivity(this, 0, i, PendingIntent.FLAG_IMMUTABLE)
    } catch (e: Exception) {
      null
    }
  }

  /** durationMs 経過後に ACTION_STOP を自己送出（自動停止 reason=auto_timer） */
  private fun scheduleAutoStop(durationMs: Long) {
    cancelAutoStopTimer()
    val runnable = Runnable {
      if (!isRunning) return@Runnable
      Log.i(TAG, "auto stop timer fired")
      startService(
        Intent(this, NemlySensorService::class.java)
          .setAction(ACTION_STOP)
          .putExtra(EXTRA_STOP_REASON, "auto_timer")
      )
    }
    autoStopRunnable = runnable
    timerHandler.postDelayed(runnable, durationMs)
  }

  private fun cancelAutoStopTimer() {
    autoStopRunnable?.let { timerHandler.removeCallbacks(it) }
    autoStopRunnable = null
  }

  private fun startForegroundCompat(text: String) {
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    nm.createNotificationChannel(
      NotificationChannel(CHANNEL_ID, "計測", NotificationManager.IMPORTANCE_LOW)
    )
    val builder = Notification.Builder(this, CHANNEL_ID)
      .setContentTitle("Nemly")
      .setContentText(text)
      .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
      .setOngoing(true)
    powerManager?.let {
      if (!it.isIgnoringBatteryOptimizations(packageName)) {
        exemptionIntent()?.let { pi -> builder.addAction(0, "電池最適化を解除", pi) }
      }
    }
    val n: Notification = builder.build()
    // health型（spec §6 Go/No-Go 確定）・OS バージョンで分岐（29未満は型指定不要）
    if (android.os.Build.VERSION.SDK_INT >= 29) {
      startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_HEALTH)
    } else {
      startForeground(NOTIFICATION_ID, n)
    }
  }

  override fun onSensorChanged(event: SensorEvent) {
    // spec §5: elapsedRealtimeNanos 基準 → 現在オフセット方式で epoch へ変換
    val offsetMs = System.currentTimeMillis() - SystemClock.elapsedRealtimeNanos() / 1_000_000
    val epochMs = offsetMs + event.timestamp / 1_000_000
    val db = SensorDbHelper.get(this)
    synchronized(events) {
      events.add(
        RawEvent(
          epochMs,
          event.values[0].toDouble(),
          event.values[1].toDouble(),
          event.values[2].toDouble()
        )
      )
      if (epochMs >= windowStartEpochMs + WindowAggregator.STEP_MS) {
        // 確定済み窓（境界未満）だけを処理し・次窓以降のイベントは保持する
        //（旧実装は events.clear() で次窓以降も消去 → 低レート時に窓内イベントが
        //  枯渇し ec=1 の窓が量産されるバグ・2026-10-29 昼寝実測で発見・修正）
        while (epochMs >= windowStartEpochMs + WindowAggregator.STEP_MS) {
          val boundary = windowStartEpochMs + WindowAggregator.STEP_MS
          val (done, rest) = WindowAggregator.partitionAtBoundary(events, boundary)
          if (done.isNotEmpty()) {
            val win = WindowAggregator.computeWindows(done, windowStartEpochMs, boundary - 1)
            for (w in win) {
              if (mode != Mode.MONITOR) {
                db.insertSample(sessionId, w.tsMs, w.amplitude, w.quality, w.eventCount)
              }
              // MONITOR/RECORDING_AUTO 中は 10秒窓をコントローラへ流す
              if (mode == Mode.MONITOR || mode == Mode.RECORDING_AUTO) {
                val screenOn = powerManager?.isInteractive ?: false
                val decision = controller.onWindow(
                  WindowInput(w.tsMs, w.amplitude < STILL_AMPLITUDE_THRESHOLD, screenOn)
                )
                handleDecision(decision)
              }
            }
          }
          events.clear()
          events.addAll(rest)
          windowStartEpochMs = boundary
        }
      }
    }
  }

  override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

  /** RECORDING の DB コミット（窓フラッシュ+finishSession）・後片付けは呼び出し側が行う */
  private fun commitSession(reason: String) {
    if (!finishing.compareAndSet(false, true)) return
    try {
      val db = SensorDbHelper.get(this)
      synchronized(events) {
        if (events.isNotEmpty()) {
          val win = WindowAggregator.computeWindows(
            events.toList(),
            windowStartEpochMs,
            windowStartEpochMs + WindowAggregator.STEP_MS - 1
          )
          for (w in win) {
            db.insertSample(sessionId, w.tsMs, w.amplitude, w.quality, w.eventCount)
          }
          events.clear()
        }
        db.finishSession(sessionId, System.currentTimeMillis(), reason)
      }
      // MLR指摘（MiniMax#10）: DB 書込が成功したときだけ finished にする（失敗時も finished だと
      // 空系列の import が走り・回収も status='finished' を待つため取り込み不能が黙る）
      lastStatus = "finished:$sessionId"
      Log.i(TAG, "recording finished: $sessionId reason=$reason origin=$currentOrigin")
    } catch (e: Exception) {
      lastStatus = "failed:$sessionId"
      Log.e(TAG, "commitSession failed: $sessionId reason=$reason", e)
    }
  }

  /** センサー監視の後片付け（自動記録無効時の完全停止で使用） */
  private fun teardownMonitoring() {
    // sensorManager は lateinit のため、ACTION_STOP が startRecording を通っていない
    // Service instance に届いた場合（JS state が recording だが FGS が死んでいる等）は
    // 未初期化アクセスで crash する — isInitialized ガードで防ぐ（2026-11-03 21:54 繰り返し停止の修正）
    if (::sensorManager.isInitialized) sensorManager.unregisterListener(this)
    wakeLock?.let { if (it.isHeld) it.release() }
    wakeLock = null
    isRunning = false
    monitoringActive = false
  }

  override fun onDestroy() {
    cancelAutoStopTimer()
    // START_STICKY が再配信しない kill を retry 上限で防御（spec §8・crash-loop 防御）
    if (isRunning) {
      retryCount++
      // MLR指摘（GLM#4）: 外側の if (isRunning) と同一条件の冗長判定を簡約
      val db = SensorDbHelper.get(this)
      if (retryCount > MAX_RETRIES) {
        lastStatus = "failed_retry_exhausted:$sessionId"
        isRunning = false
        db?.markFailed(sessionId, "retry_exhausted")
        Log.e(TAG, "retry exhausted: $sessionId")
      }
      // 上限内は START_STICKY による再配信を待つ（ret 向けの明示再起動はしない）
    }
    super.onDestroy()
  }

  /** spec §5・破棄テレメトリのファイル Sink（files/autoTrackTelemetry.jsonl・端末ローカルのみ） */
  private inner class FileTelemetrySink : AutoTrackTelemetry.Sink {
    private val file = File(filesDir, "autoTrackTelemetry.jsonl")

    override fun append(line: String) {
      try {
        file.appendText(line)
      } catch (e: Exception) {
        Log.e(TAG, "telemetry append failed", e)
      }
    }

    override fun currentSize(): Long = if (file.exists()) file.length() else 0L

    override fun rotate() {
      try {
        if (file.exists()) file.delete()
        file.createNewFile()
      } catch (e: Exception) {
        Log.e(TAG, "telemetry rotate failed", e)
      }
    }
  }

  private val TAG = "NemlySensorService"
}
