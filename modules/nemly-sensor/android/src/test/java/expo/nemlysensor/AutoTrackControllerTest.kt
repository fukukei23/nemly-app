package expo.nemlysensor

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AutoTrackControllerTest {
  /** 10秒窓の起点を 2026-12-20 23:00 JST に置く（睡眠帯内） */
  private val t0 = SleepBandTestEpoch.at(23, 0)
  private fun params() = AutoTrackParams(22, 8, 15, 0.9, 8)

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

  // ---- r5 廃止回帰契約（12-23実測の回帰契約） ----
  @Test fun `帯内では20分完全静止が続いても破棄されない（r5廃止回帰契約）`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    // r4までなら120窓でDISCARD発火・r5ではいかなる静止継続でもEND/破棄しない
    var d = Decision.NONE
    (0 until 120).map { WindowInput(t0 + 900_000L + it * 10_000L, true, false) }.forEach { w ->
      val r = c.onWindow(w)
      assertTrue("r5ではDISCARD/END_MAX_DURATION以外の異常Decisionを出さない", r != Decision.END_MAX_DURATION)
      d = r
    }
    assertEquals(Decision.NONE, d)
  }

  @Test fun `12-23夜再現シナリオ（auto_wake→再入眠→長時間静止）で全区間が保持される`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    // 途中覚醒（auto_wake相当）: 高活動でSTOP（保存あり）
    (0 until 28).map { WindowInput(t0 + 900_000L + it * 10_000L, isStill = false, screenOn = false) }
      .forEach { c.onWindow(it) }
    // 再入眠（既に静止状態から開始）→ 長時間静止しても破棄されない
    val restart = t0 + 2_100_000L
    stillWindows(15).map { it.copy(tsMs = restart + (it.tsMs - t0)) }.forEach { c.onWindow(it) }
    c.notifyAutoStarted(restart + 900_000L)
    var d = Decision.NONE
    (0 until 300).map { WindowInput(restart + 900_000L + it * 10_000L, true, false) }
      .forEach { w -> val r = c.onWindow(w); if (r != Decision.NONE) d = r }
    assertEquals("12-23夜で3回破棄を生んだ20分静止が・r5では50分静止でも何も返さない", Decision.NONE, d)
  }

  // ---- r5: 12時間上限（病理ケースの安全弁） ----
  @Test fun `12時間経過でEND_MAX_DURATIONを返す`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    val start = t0 + 900_000L
    c.notifyAutoStarted(start)
    // 12時間（4320窓）を直接イテレーションせず・開始から12時間経過後の窓を1つ渡す
    val d = c.onWindow(WindowInput(start + AutoTrackController.MAX_DURATION_MS, true, false))
    assertEquals(Decision.END_MAX_DURATION, d)
  }

  @Test fun `12時間未満ではEND_MAX_DURATIONを返さない`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    val start = t0 + 900_000L
    c.notifyAutoStarted(start)
    val d = c.onWindow(WindowInput(start + AutoTrackController.MAX_DURATION_MS - 10_000L, true, false))
    assertEquals(Decision.NONE, d)
  }

  @Test fun `12時間上限と起床検知は帯外でも動く（帯明け後のセッション終了契約）`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    val start = t0 + 900_000L
    c.notifyAutoStarted(start)
    // 帯明け後（09:00）の起床動作: 高活動28窓でSTOPが発火する（r4までは帯外でNONE固定の潜在欠陥）
    var d = Decision.NONE
    (0 until 28).map { WindowInput(SleepBandTestEpoch.at(9, 0) + it * 10_000L, isStill = false, screenOn = false) }
      .forEach { w -> val r = c.onWindow(w); if (r != Decision.NONE) d = r }
    assertEquals(Decision.STOP, d)
    // 12h上限も帯外で発火する
    val c2 = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c2.onWindow(it) }
    val start2 = t0 + 900_000L
    c2.notifyAutoStarted(start2)
    val d2 = c2.onWindow(WindowInput(start2 + AutoTrackController.MAX_DURATION_MS, true, false))
    assertEquals(Decision.END_MAX_DURATION, d2)
  }

  // ---- 起床検知 OR 合成 ----
  @Test fun `高活動率がしきい値超で自動停止判定`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    // 5分窓（30窓）の高活動率を閾値超にする: 28/30=93%（STOP発火後の窓で上書きされないように）
    var d = Decision.NONE
    (0 until 30).map { i ->
      WindowInput(t0 + 900_000L + i * 10_000L, isStill = i >= 28, screenOn = false)
    }.forEach { w -> val r = c.onWindow(w); if (r != Decision.NONE) d = r }
    assertEquals(Decision.STOP, d)
  }

  @Test fun `画面ON継続8分で自動停止判定`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    // 静止+画面ONで高活動経路を発火させず・画面ON継続単独でSTOPを検証
    var d = Decision.NONE
    (0 until 48).map { WindowInput(t0 + 900_000L + it * 10_000L, isStill = true, screenOn = true) }.forEach { w -> val r = c.onWindow(w); if (r != Decision.NONE) d = r }
    assertEquals(Decision.STOP, d)
  }

  // ---- データゼロ夜カウンタ（fail条件6の契約） ----
  @Test fun `ゼロ夜カウンタが帯単位で動く`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    c.markBandEvaluated(c.bandKeyForTest(SleepBandTestEpoch.at(23, 0)), autoSessionSaved = false)
    assertEquals(1, c.zeroNightStreak())
    c.markBandEvaluated("k2", autoSessionSaved = true)
    assertEquals(0, c.zeroNightStreak())
  }

  @Test fun `保存のない帯で翌帯に切り替えるとゼロ夜カウンタが増える`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    // r5: 保存なしで帯外へ抜ける（破棄は廃止されたため・帯外は前置静止クリアのみ）
    c.onWindow(WindowInput(SleepBandTestEpoch.at(20, 59), true, false)) // 帯切替
    assertEquals(1, c.zeroNightStreak())
  }

  @Test fun `auto保存（STOP）後に帯をまたぐとゼロ夜カウンタは0`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    // 高活動28窓でSTOP（保存あり）
    (0 until 28).map { WindowInput(t0 + 900_000L + it * 10_000L, isStill = false, screenOn = false) }
      .forEach { c.onWindow(it) }
    c.onWindow(WindowInput(SleepBandTestEpoch.at(20, 59), true, false)) // 帯切替
    assertEquals(0, c.zeroNightStreak())
  }

  // ---- auto_start telemetry 材料（前置静止静止系列） ----
  @Test fun `START時に前置静止の静止系列が取得でき・消費後にクリアされる`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    val series = c.consumePreStillSeries()
    assertEquals(90, series.size)
    assertTrue(series.all { it })
    // 消費後はクリアされる（二重計上防止）
    assertTrue(c.consumePreStillSeries().isEmpty())
  }

  @Test fun `前置静止が途中で切れると静止系列はクリアされる`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(10).forEach { c.onWindow(it) }
    c.onWindow(WindowInput(tsMs = t0 + 600_000L, isStill = false, screenOn = false)) // 活動でリセット
    assertTrue(c.consumePreStillSeries().isEmpty())
  }

  // ---- MLR r2統合修正のテスト ----
  @Test fun `自動開始時に前セッションの起床検知カウンタを引き継がない`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    // セッション1: 画面ON継続30窓（screenOnStreak=30・STOP未発火）
    (0 until 30).map { WindowInput(t0 + 900_000L + it * 10_000L, isStill = true, screenOn = true) }
      .forEach { c.onWindow(it) }
    // 新セッション開始（notifyAutoStarted再呼び・r2修正前はscreenOnStreak=30が残存）
    c.notifyAutoStarted(t0 + 1_500_000L)
    // 47窓の静止+画面ONではSTOPしない（48窓で発火する契約・残存があれば30+47で早発）
    var d = Decision.NONE
    (0 until 47).map { WindowInput(t0 + 1_500_000L + it * 10_000L, isStill = true, screenOn = true) }
      .forEach { w -> val r = c.onWindow(w); if (r != Decision.NONE) d = r }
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
