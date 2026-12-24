package expo.nemlysensor

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * restoreMode の残留処理判定（12-24 L329修復・純関数）
 *
 * 背景: プロセス死亡で commitSession に到達できなかった計測行が status=recording のまま
 * 永久残留する（実機5件蓄積実測・01_DECISIONS/nemly-app/2026-12-24_空manual行と
 * recording残留の原因特定.md）。判定を純関数に分離して JVM test で検証する。
 */
class RestoreCleanupTest {

  @Test fun `auto_track無効はMANUAL_OFF・クローズは実施する`() {
    val d = RestoreCleanup.decide("MONITOR", autoTrackEnabled = false, serviceRunning = false)
    assertEquals(NemlySensorService.Mode.MANUAL_OFF, d.mode)
    assertEquals(true, d.closeOrphanRecordings)
  }

  @Test fun `RECORDING_MANUAL保存はMONITORへ降格・クローズする`() {
    val d = RestoreCleanup.decide("RECORDING_MANUAL", autoTrackEnabled = true, serviceRunning = false)
    assertEquals(NemlySensorService.Mode.MONITOR, d.mode)
    assertEquals(true, d.closeOrphanRecordings)
  }

  @Test fun `RECORDING_AUTO保存はMONITORへ降格・クローズする`() {
    val d = RestoreCleanup.decide("RECORDING_AUTO", autoTrackEnabled = true, serviceRunning = false)
    assertEquals(NemlySensorService.Mode.MONITOR, d.mode)
    assertEquals(true, d.closeOrphanRecordings)
  }

  @Test fun `MONITOR保存はMONITOR維持・クローズする`() {
    // 降格不要でも・startSession後persistMode前の死亡窓（NemlySensorService.kt 旧:207-209順序）で
    // recording行だけが残る可能性があるため・fresh起動ならクローズする
    val d = RestoreCleanup.decide("MONITOR", autoTrackEnabled = true, serviceRunning = false)
    assertEquals(NemlySensorService.Mode.MONITOR, d.mode)
    assertEquals(true, d.closeOrphanRecordings)
  }

  @Test fun `MANUAL_OFF保存はMANUAL_OFF維持・クローズする`() {
    val d = RestoreCleanup.decide("MANUAL_OFF", autoTrackEnabled = true, serviceRunning = false)
    assertEquals(NemlySensorService.Mode.MANUAL_OFF, d.mode)
    assertEquals(true, d.closeOrphanRecordings)
  }

  @Test fun `保存値nullはMANUAL_OFF・クローズする`() {
    val d = RestoreCleanup.decide(null, autoTrackEnabled = true, serviceRunning = false)
    assertEquals(NemlySensorService.Mode.MANUAL_OFF, d.mode)
    assertEquals(true, d.closeOrphanRecordings)
  }

  @Test fun `不正な保存値はMANUAL_OFFへフォールバック・クローズする`() {
    val d = RestoreCleanup.decide("BROKEN_MODE", autoTrackEnabled = true, serviceRunning = false)
    assertEquals(NemlySensorService.Mode.MANUAL_OFF, d.mode)
    assertEquals(true, d.closeOrphanRecordings)
  }

  @Test fun `同一プロセス内の再onCreateでは生きている計測行を閉じない`() {
    // 同一プロセスでサービス再生成（稀経路）の際・実行中の計測行を誤爆しないガード
    val d = RestoreCleanup.decide("RECORDING_MANUAL", autoTrackEnabled = true, serviceRunning = true)
    assertEquals(NemlySensorService.Mode.MONITOR, d.mode)
    assertEquals(false, d.closeOrphanRecordings)
  }
}
