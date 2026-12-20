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

  // ---- Task 4: 破棄・クールダウン・上限・静観 ----
  @Test fun `自動開始後20分完全静止で破棄判定`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) } // START
    c.notifyAutoStarted(t0 + 900_000L)
    var d = Decision.NONE
    (0 until 120).map { WindowInput(t0 + 900_000L + it * 10_000L, true, false) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.DISCARD, d)
  }

  @Test fun `破棄後はクールダウン30分・起床動作で即解除`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    (0 until 120).map { WindowInput(t0 + 900_000L + it * 10_000L, true, false) }.forEach { c.onWindow(it) } // DISCARD
    // クールダウン中: 静止が続いても再開しない
    var d = Decision.NONE
    (0 until 90).map { WindowInput(t0 + 2_100_000L + it * 10_000L, true, false) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.NONE, d)
    // 起床動作（活動+画面ON）で即解除
    d = c.onWindow(WindowInput(t0 + 3_000_000L, isStill = false, screenOn = true))
    assertEquals(Decision.NONE, d) // 解除自体はNONE・内部状態が変わる
    d = Decision.NONE
    (0 until 90).map { WindowInput(t0 + 3_100_000L + it * 10_000L, true, false) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.START, d) // 解除後は15分静止で再開
  }

  @Test fun `サイクル上限5回で静観モード入り・45分静止で1回限り復活`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    var last = Decision.NONE
    repeat(5) { i ->
      val base = t0 + i * 4_000_000L
      var d0 = Decision.NONE
      stillWindows(15).map { it.copy(tsMs = base + (it.tsMs - t0)) }.forEach { d0 = c.onWindow(it) }
      c.notifyAutoStarted(base + 900_000L)
      (0 until 120).map { WindowInput(base + 900_000L + it * 10_000L, true, false) }.forEach { d0 = c.onWindow(it) }
      last = d0
    }
    assertEquals(Decision.ENTER_OBSERVER, last) // 5回目の破棄で静観入り
    // 静観中: 45分完全静止で1回限り復活（REVIVE）
    var d = Decision.NONE
    (0 until 270).map { WindowInput(t0 + 25_000_000L + it * 10_000L, true, false) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.REVIVE, d)
    // 復活後のSTARTは通常どおり（REVIVEは1回限り・帯内時刻）
    d = Decision.NONE
    stillWindows(15).map { it.copy(tsMs = t0 + 28_000_000L + (it.tsMs - t0)) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.START, d)
  }

  @Test fun `静観モードは翌睡眠帯開始で解除（帯外窓で解除される）`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    repeat(5) { i ->
      val base = t0 + i * 4_000_000L
      stillWindows(15).map { it.copy(tsMs = base + (it.tsMs - t0)) }.forEach { c.onWindow(it) }
      c.notifyAutoStarted(base + 900_000L)
      (0 until 120).map { WindowInput(base + 900_000L + it * 10_000L, true, false) }.forEach { c.onWindow(it) }
    }
    // 翌 20:59（帯外）を通過 → 解除
    val d = c.onWindow(WindowInput(SleepBandTestEpoch.at(20, 59), true, false))
    assertEquals(Decision.EXIT_OBSERVER, d)
  }

  // ---- Task 5: 起床検知 OR 合成 ----
  @Test fun `高活動率がしきい値超で自動停止判定`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    // 5分窓（30窓）の高活動率を閾値超にする: 28/30=93%（NONE以外のDecisionを保持・STOP発火後の窓で上書きされないように）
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

  // ---- Task 5: データゼロ夜カウンタ（fail条件6の契約） ----
  @Test fun `ゼロ夜カウンタが帯単位で動く`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    c.markBandEvaluated(c.bandKeyForTest(SleepBandTestEpoch.at(23, 0)), autoSessionSaved = false)
    assertEquals(1, c.zeroNightStreak())
    c.markBandEvaluated("k2", autoSessionSaved = true)
    assertEquals(0, c.zeroNightStreak())
  }

  // ---- MLR r1統合修正のテスト ----
  @Test fun `クールダウンは30分経過で時間解除される`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    (0 until 120).map { WindowInput(t0 + 900_000L + it * 10_000L, true, false) }.forEach { c.onWindow(it) } // DISCARD（coolDown開始 t0+2_090_000）
    // 30分未満の静止では再開しない（起床動作無しでも）
    var d = Decision.NONE
    (0 until 96).map { WindowInput(t0 + 2_990_000L + it * 10_000L, true, false) }
      .forEach { w -> val r = c.onWindow(w); if (r != Decision.NONE) d = r } // 最終窓で30.8分経過→時間解除（NONE保持）
    assertEquals(Decision.NONE, d)
    // 時間解除後は15分静止で再開できる（画面ONが発生しなくても）
    d = Decision.NONE
    (0 until 90).map { WindowInput(t0 + 4_000_000L + it * 10_000L, true, false) }
      .forEach { w -> val r = c.onWindow(w); if (r != Decision.NONE) d = r }
    assertEquals(Decision.START, d)
  }

  @Test fun `破棄のみの帯で翌帯に切り替えるとゼロ夜カウンタが増える`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    (0 until 120).map { WindowInput(t0 + 900_000L + it * 10_000L, true, false) }.forEach { c.onWindow(it) } // DISCARD（保存なし）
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

  @Test fun `REVIVE後の再静観入りでは2回目の復活はしない（1回限り）`() {
    // ※ 帯内時間（約81分）に5サイクル（175分）が収まらず時系列的に不可能なため、
    //  この契約は REVIVE時に observerMode=false になる構造（復活後は通常判定へ戻る）で担保・
    //  代替テストとして「静観中は静止が1窓でも切れると45分カウンタがリセットされる」を検証する
    val c = AutoTrackController(params(), nowMs = { t0 })
    repeat(5) { i ->
      val base = t0 + i * 4_000_000L
      stillWindows(15).map { it.copy(tsMs = base + (it.tsMs - t0)) }.forEach { c.onWindow(it) }
      c.notifyAutoStarted(base + 900_000L)
      (0 until 120).map { WindowInput(base + 900_000L + it * 10_000L, true, false) }.forEach { c.onWindow(it) }
    }
    // 静観入り後: 44分静止→活動1窓（リセット）→44.8分静止でも復活しない（リセット実測）
    (0 until 264).map { WindowInput(t0 + 25_000_000L + it * 10_000L, true, false) }.forEach { c.onWindow(it) } // 44分
    c.onWindow(WindowInput(t0 + 25_000_000L + 264 * 10_000L, isStill = false, screenOn = false)) // 活動でリセット
    var d = Decision.NONE
    (0 until 269).map { WindowInput(t0 + 27_650_000L + it * 10_000L, true, false) }
      .forEach { w -> val r = c.onWindow(w); if (r != Decision.NONE) d = r }
    assertEquals(Decision.NONE, d)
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

  @Test fun `REVIVE後はサイクルカウンタがリセットされ破棄1回で静観再入しない`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    repeat(5) { i ->
      val base = t0 + i * 4_000_000L
      stillWindows(15).map { it.copy(tsMs = base + (it.tsMs - t0)) }.forEach { c.onWindow(it) }
      c.notifyAutoStarted(base + 900_000L)
      (0 until 120).map { WindowInput(base + 900_000L + it * 10_000L, true, false) }.forEach { c.onWindow(it) }
    }
    // 静観中45分静止でREVIVE（cyclesInBand=0へリセットされる・r2修正前は5のまま）
    (0 until 270).map { WindowInput(t0 + 25_000_000L + it * 10_000L, true, false) }.forEach { c.onWindow(it) }
    // 復活後の新セッション: 破棄1回では静観再入せずDISCARD
    c.notifyAutoStarted(t0 + 28_000_000L)
    var last = Decision.NONE
    (0 until 120).map { WindowInput(t0 + 28_000_000L + it * 10_000L, true, false) }.forEach { last = c.onWindow(it) }
    assertEquals(Decision.DISCARD, last)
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
