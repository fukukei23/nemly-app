package expo.nemlysensor

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AutoTrackControllerTest {
  /** 10秒窓の起点を 2026-12-20 23:00 JST に置く（睡眠帯内） */
  private val t0 = SleepBandTestEpoch.at(23, 0)
  private fun params() = AutoTrackParams(22, 8, 15, 20, 30, 5, 45, 0.9, 8)

  /** preStillMinutes 分の静止窓を作る（完全静止・画面OFF） */
  private fun stillWindows(minutes: Int): List<WindowInput> =
    (0 until minutes * 6).map { WindowInput(tsMs = t0 + it * 10_000L, isStill = true, screenOn = false) }

  @Test fun `15分完全静止+画面OFFで開始判定`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    var d = Decision.NONE
    for (w in stillWindows(15)) d = c.onWindow(w)
    assertEquals(Decision.START, d)
  }

  @Test fun `14分では開始しない`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    var d = Decision.NONE
    for (w in stillWindows(14)) d = c.onWindow(w)
    assertEquals(Decision.NONE, d)
  }

  @Test fun `活動1回で前置カウンタがリセットされる`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    var d = Decision.NONE
    for (w in stillWindows(10)) d = c.onWindow(w)
    d = c.onWindow(WindowInput(tsMs = t0 + 600_000L, isStill = false, screenOn = false)) // 活動
    for (w in stillWindows(5)) d = c.onWindow(w) // さらに5分静止（累積10分+リセット後5分=5分）
    assertEquals(Decision.NONE, d) // リセット後5分では不発
  }

  @Test fun `画面ON中は開始しない`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    var d = Decision.NONE
    (0 until 90).map { WindowInput(tsMs = t0 + it * 10_000L, isStill = true, screenOn = true) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.NONE, d)
  }

  @Test fun `睡眠帯外では開始しない`() {
    val tDay = SleepBandTestEpoch.at(12, 0)
    val c = AutoTrackController(params(), nowMs = { tDay })
    var d = Decision.NONE
    stillWindows(15).map { it.copy(tsMs = tDay + (it.tsMs - t0)) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.NONE, d)
  }

  @Test fun `手動記録中は判定スキップ`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    c.setManualRecording(true)
    var d = Decision.NONE
    stillWindows(15).forEach { d = c.onWindow(it) }
    assertEquals(Decision.NONE, d)
  }
}

/** テスト用のエポック生成（SleepBandTest と同じ構成・重複を避けるため別オブジェクトに） */
object SleepBandTestEpoch {
  fun at(hour: Int, minute: Int = 0): Long {
    val c = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("Asia/Tokyo"))
    c.set(2026, java.util.Calendar.DECEMBER, 20, hour, minute, 0)
    c.set(java.util.Calendar.MILLISECOND, 0)
    return c.timeInMillis
  }
}
