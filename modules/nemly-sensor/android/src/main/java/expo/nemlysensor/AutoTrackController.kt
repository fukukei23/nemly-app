package expo.nemlysensor

/** 10秒窓1個分の入力（Service の WindowAggregator 結果から組み立てる） */
data class WindowInput(val tsMs: Long, val isStill: Boolean, val screenOn: Boolean)

enum class Decision { NONE, START, STOP, END_MAX_DURATION }

/**
 * 自動記録判定の純粋状態機械（spec §2/§4/§5・Android非依存・r5）
 * Service が onWindow() に 10秒窓を流し・返る Decision で ForegroundService を操作する
 * r5: 自動破棄・クールダウン・サイクル上限/静観モードは廃止（帯内の静止継続は「まだ眠っている」正常状態・
 * 12-23夜に20分破棄が実睡眠を誤殺した構造欠陥の除去）。終了は起床検知(STOP)・12時間上限
 * (END_MAX_DURATION・samples保持)・手動切替（Service経由）の3経路のみ
 */
class AutoTrackController(
  private val params: AutoTrackParams,
  private val nowMs: () -> Long,
) {
  // 就寝検知（前置静止）
  private var preStillCount = 0
  private val preStillNeed = params.preStillMinutes * 6 // 10秒窓換算
  /** 前置静止期間の静止系列（auto_start telemetry の preStationarySeries・最大 preStillNeed 値） */
  private val preStillSeries = mutableListOf<Boolean>()

  // RECORDING(auto) 中の起床検知・12時間上限
  private var autoStartMs = 0L

  // 起床検知（OR合成）
  private var highActCount = 0          // 5分窓=30窓の高活動フラグ数
  private val highActNeed = Math.ceil(30 * params.highActivityRateThreshold).toInt() // しきい値0.9なら27/30
  private var screenOnStreak = 0        // 画面ON継続窓数
  private val screenOnNeed = params.screenOnWakeMinutes * 6

  private var lastBandKey = ""

  // ゼロ夜評価（fail条件6）: 帯切替時に自動評価する
  private var autoSavedInBand = false

  // データゼロ夜（fail条件6）
  private var zeroNightStreak = 0

  // 手動記録フラグ（Service が start/stop に合わせて setManualRecording を呼ぶ）
  private var manualRecording = false

  fun setManualRecording(v: Boolean) { manualRecording = v }

  /** Service が自動開始した直後に呼ぶ（12時間上限の起点・起床検知カウンタもリセット） */
  fun notifyAutoStarted(startMs: Long) {
    autoStartMs = startMs
    highActCount = 0
    screenOnStreak = 0
    lastBandKey = bandKeyOf(startMs)
  }

  /** 自動停止（起床検知・12時間上限）ではゼロ夜評価の材料として保存済みを記録 */
  fun notifyAutoStoppedByWake(endMs: Long) { autoSavedInBand = true }

  /** 手動セッション保存時もゼロ夜評価の材料とする（fail条件6・保存が1件でもあればゼロ夜でない） */
  fun notifySessionSaved() { autoSavedInBand = true }

  /** START 判定時に Service が telemetry へ書く前置静止静止系列を返してクリアする（二重計上防止） */
  fun consumePreStillSeries(): List<Boolean> {
    val series = preStillSeries.toList()
    preStillSeries.clear()
    return series
  }

  private fun bandKeyOf(ms: Long): String {
    val c = java.util.Calendar.getInstance()
    c.timeInMillis = ms
    // 睡眠帯の「開始日」をキーにする（22時開始なら当日日付・帯外は翌日に繰り上げ）
    var day = c.get(java.util.Calendar.DAY_OF_YEAR)
    if (c.get(java.util.Calendar.HOUR_OF_DAY) < params.bandStartHour) day -= 1
    return "${c.get(java.util.Calendar.YEAR)}-$day"
  }

  fun bandKeyForTest(ms: Long): String = bandKeyOf(ms)

  /** Service が睡眠帯を締めた時（帯終了 or アプリ起動時の前晩評価）に呼ぶ */
  fun markBandEvaluated(bandKey: String, autoSessionSaved: Boolean) {
    zeroNightStreak = if (autoSessionSaved) 0 else zeroNightStreak + 1
  }

  fun zeroNightStreak(): Int = zeroNightStreak

  fun onWindow(w: WindowInput): Decision {
    // 翌睡眠帯への切り替えでゼロ夜評価（fail条件6の契約源）
    val key = bandKeyOf(w.tsMs)
    if (lastBandKey.isNotEmpty() && key != lastBandKey) {
      zeroNightStreak = if (autoSavedInBand) 0 else zeroNightStreak + 1
      autoSavedInBand = false
      lastBandKey = key
    }
    if (manualRecording) return Decision.NONE

    // RECORDING(auto) 中: 12時間上限 → 起床検知（OR合成）— 両方とも帯非依存
    //（r4までの帯外チェックは「帯明け後のセッションが起床検知でも終了しない」潜在欠陥だった・r5で修正）
    if (autoStartMs != 0L) {
      // 12時間上限（r5新設・病理ケースの安全弁・samples保持でデータ破棄なし）
      if (w.tsMs - autoStartMs >= MAX_DURATION_MS) {
        autoStartMs = 0L
        autoSavedInBand = true
        return Decision.END_MAX_DURATION
      }
      // 起床検知（OR合成）: 高活動率 or 画面ON継続
      if (w.isStill) highActCount = 0 else highActCount++
      if (highActCount >= highActNeed) { // 5分窓で高活動率>=しきい値（0.9なら27/30・Phase 2校正対象）
        highActCount = 0
        autoStartMs = 0L
        notifyAutoStoppedByWake(w.tsMs)
        return Decision.STOP
      }
      if (w.screenOn) screenOnStreak++ else screenOnStreak = 0
      if (screenOnStreak >= screenOnNeed) {
        screenOnStreak = 0
        autoStartMs = 0L
        notifyAutoStoppedByWake(w.tsMs)
        return Decision.STOP
      }
      // r5: 帯内の静止継続は「まだ眠っている」の正常状態（旧20分破棄は廃止）
      return Decision.NONE
    }

    if (!SleepBand.isInSleepWindow(w.tsMs, params.bandStartHour, params.bandEndHour)) {
      preStillCount = 0
      preStillSeries.clear()
      return Decision.NONE
    }

    // 就寝検知（前置静止）
    if (w.isStill && !w.screenOn) {
      preStillCount++
      if (preStillSeries.size < preStillNeed) preStillSeries.add(true)
      if (preStillCount >= preStillNeed) { preStillCount = 0; return Decision.START }
    } else {
      preStillCount = 0 // 完全静止のリセット規則（活動1回 or 画面ON）
      preStillSeries.clear()
    }
    return Decision.NONE
  }

  companion object {
    /** 12時間上限（r5新設・病理ケースの安全弁・samples保持でデータ破棄なし） */
    const val MAX_DURATION_MS: Long = 12L * 60 * 60 * 1000
  }
}
