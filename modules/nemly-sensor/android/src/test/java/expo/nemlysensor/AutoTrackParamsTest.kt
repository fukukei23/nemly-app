package expo.nemlysensor

import org.junit.Assert.assertEquals
import org.junit.Test

class AutoTrackParamsTest {
  private class FakeStore(var map: Map<String, Int>) : AutoTrackParams.Store {
    override fun getInt(key: String, def: Int): Int = map[key] ?: def
  }

  @Test fun `デフォルト値はspec §10どおり`() {
    val p = AutoTrackParams.load(AutoTrackParams.Store { _, def -> def })
    assertEquals(22, p.bandStartHour)
    assertEquals(8, p.bandEndHour)
    assertEquals(15, p.preStillMinutes)
    assertEquals(20, p.discardMinutes)
    assertEquals(30, p.cooldownMinutes)
    assertEquals(5, p.cycleLimit)
    assertEquals(45, p.reviveStillMinutes)
    // MLR r3 GLM指摘: bitsのIntラウンドトリップによるNaN化を検知する契約テスト
    assertEquals(0.9, p.highActivityRateThreshold, 1e-9)
  }

  @Test fun `SharedPreferences由来の値で上書きされる`() {
    val p = AutoTrackParams.load(FakeStore(mapOf("sleep_band_start" to 23, "pre_still_minutes" to 10)))
    assertEquals(23, p.bandStartHour)
    assertEquals(10, p.preStillMinutes)
    assertEquals(20, p.discardMinutes) // 未設定キーはデフォルト維持
  }

  @Test fun `high_activity_threshold_pct の上書き経路も正しく復元される`() {
    // r3修正（100分率Int保存）の上書き経路契約・Phase 2校正がこのキー経由で行われる
    val p = AutoTrackParams.load(FakeStore(mapOf("high_activity_threshold_pct" to 80)))
    assertEquals(0.8, p.highActivityRateThreshold, 1e-9)
  }
}
