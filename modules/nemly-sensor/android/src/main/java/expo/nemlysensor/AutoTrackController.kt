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

  // 手動記録フラグ（Service が start/stop に合わせて setManualRecording を呼ぶ）
  private var manualRecording = false

  fun setManualRecording(v: Boolean) { manualRecording = v }

  fun onWindow(w: WindowInput): Decision {
    if (manualRecording) return Decision.NONE
    if (!SleepBand.isInSleepWindow(w.tsMs, params.bandStartHour, params.bandEndHour)) {
      preStillCount = 0
      return Decision.NONE
    }
    if (w.isStill && !w.screenOn) {
      preStillCount++
      if (preStillCount >= preStillNeed) {
        preStillCount = 0
        return Decision.START
      }
    } else {
      preStillCount = 0 // 完全静止のリセット規則（活動1回 or 画面ON）
    }
    return Decision.NONE
  }
}
