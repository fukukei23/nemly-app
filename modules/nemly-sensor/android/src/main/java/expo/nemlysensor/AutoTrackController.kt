package expo.nemlysensor

/** 10秒窓1個分の入力（Service の WindowAggregator 結果から組み立てる） */
data class WindowInput(val tsMs: Long, val isStill: Boolean, val screenOn: Boolean)

enum class Decision { NONE, START, DISCARD, STOP, ENTER_OBSERVER, EXIT_OBSERVER, REVIVE }

/**
 * 自動記録判定の純粋状態機械（spec §2/§4/§5・Android非依存）
 * Service が onWindow() に 10秒窓を流し・返る Decision で ForegroundService を操作する
 */
class AutoTrackController(
  private val params: AutoTrackParams,
  private val nowMs: () -> Long,
) {
  // 就寝検知（前置静止）
  private var preStillCount = 0
  private val preStillNeed = params.preStillMinutes * 6 // 10秒窓換算

  // RECORDING(auto) 中の破棄判定
  private var autoStartMs = 0L
  private var autoStillCount = 0
  private val discardNeed = params.discardMinutes * 6

  // クールダウン
  private var discardAtMs = Long.MIN_VALUE
  private var coolDown = false

  // サイクル上限・静観
  private var cyclesInBand = 0
  private var observerMode = false
  private var reviveUsed = false
  private var reviveStillCount = 0
  private val reviveNeed = params.reviveStillMinutes * 6

  private var lastBandKey = ""

  // 起床検知（OR合成）
  private var highActCount = 0          // 5分窓=30窓の高活動フラグ数
  private var screenOnStreak = 0        // 画面ON継続窓数
  private val screenOnNeed = params.screenOnWakeMinutes * 6

  // データゼロ夜（fail条件6）
  private var zeroNightStreak = 0

  // 手動記録フラグ（Service が start/stop に合わせて setManualRecording を呼ぶ）
  private var manualRecording = false

  fun setManualRecording(v: Boolean) { manualRecording = v }

  /** Service が自動開始した直後に呼ぶ（破棄タイマの起点） */
  fun notifyAutoStarted(startMs: Long) {
    autoStartMs = startMs
    autoStillCount = 0
    cyclesInBand++
    lastBandKey = bandKeyOf(startMs)
  }

  /** Service がセッションを終えた（破棄/停止を反映）直後に呼ぶ */
  fun notifyAutoEnded(endMs: Long) { discardAtMs = endMs; coolDown = true }

  /** 自動停止（起床検知）ではクールダウンに入れない */
  fun notifyAutoStoppedByWake(endMs: Long) { coolDown = false }

  private fun bandKeyOf(ms: Long): String {
    val c = java.util.Calendar.getInstance()
    c.timeInMillis = ms
    // 睡眠帯の「開始日」をキーにする（22時開始なら当日日付・帯外は翌日に繰り上げ）
    var day = c.get(java.util.Calendar.DAY_OF_YEAR)
    if (c.get(java.util.Calendar.HOUR_OF_DAY) < params.bandStartHour) day -= 1
    return "${c.get(java.util.Calendar.YEAR)}-$day"
  }

  fun isObserver(): Boolean = observerMode
  fun cyclesInBand(): Int = cyclesInBand
  fun discardCount(): Int = cyclesInBand

  fun bandKeyForTest(ms: Long): String = bandKeyOf(ms)

  /** Service が睡眠帯を締めた時（帯終了 or アプリ起動時の前晩評価）に呼ぶ */
  fun markBandEvaluated(bandKey: String, autoSessionSaved: Boolean) {
    zeroNightStreak = if (autoSessionSaved) 0 else zeroNightStreak + 1
  }

  fun zeroNightStreak(): Int = zeroNightStreak

  fun onWindow(w: WindowInput): Decision {
    // 翌睡眠帯への切り替えで静観解除・カウンタリセット
    val key = bandKeyOf(w.tsMs)
    if (lastBandKey.isNotEmpty() && key != lastBandKey) {
      lastBandKey = key
      cyclesInBand = 0
      reviveUsed = false
      if (observerMode) { observerMode = false; return Decision.EXIT_OBSERVER }
    }
    if (manualRecording) return Decision.NONE
    if (!SleepBand.isInSleepWindow(w.tsMs, params.bandStartHour, params.bandEndHour)) {
      preStillCount = 0
      return Decision.NONE
    }

    // RECORDING(auto) 中: 起床検知（OR合成）→ 20分完全静止→破棄
    if (autoStartMs != 0L) {
      // 起床検知（OR合成）: 高活動率 or 画面ON継続
      if (w.isStill) highActCount = 0 else highActCount++
      if (highActCount >= 28) { // 5分窓で高活動率>=28/30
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
      if (w.isStill && !w.screenOn) autoStillCount++ else autoStillCount = 0
      if (autoStillCount >= discardNeed) {
        autoStartMs = 0L
        notifyAutoEnded(w.tsMs)
        if (cyclesInBand >= params.cycleLimit && !observerMode) {
          observerMode = true
          return Decision.ENTER_OBSERVER
        }
        return Decision.DISCARD
      }
      return Decision.NONE
    }

    // 静観モード: 45分完全静止で1回限り復活（クールダウンより先に判定・破棄時のcoolDown=trueが復活を阻害しないように）
    if (observerMode) {
      if (w.isStill && !w.screenOn) {
        reviveStillCount++
        if (!reviveUsed && reviveStillCount >= reviveNeed) {
          reviveUsed = true
          reviveStillCount = 0
          observerMode = false // 復活=通常判定へ戻る（1回限り）
          coolDown = false
          return Decision.REVIVE
        }
      } else reviveStillCount = 0
      return Decision.NONE
    }

    // クールダウン: 起床動作（活動+画面ON）で即解除・それ以外は待つ
    if (coolDown) {
      if (!w.isStill && w.screenOn) { coolDown = false }
      else return Decision.NONE
    }

    // 就寝検知（前置静止）
    if (w.isStill && !w.screenOn) {
      preStillCount++
      if (preStillCount >= preStillNeed) { preStillCount = 0; return Decision.START }
    } else preStillCount = 0 // 完全静止のリセット規則（活動1回 or 画面ON）
    return Decision.NONE
  }
}
