package expo.nemlysensor

/**
 * プロセス復帰時の残留処理判定（12-24 L329修復・純関数）
 *
 * 背景: プロセス死亡で commitSession に到達できなかった計測行が status=recording のまま
 * 永久残留する（実機5件蓄積実測・01_DECISIONS/nemly-app/2026-12-24_空manual行と
 * recording残留の原因特定.md）。復帰時の判定（Mode決定+残留行クローズ要否）を
 * 純関数に分離し JVM test で検証する。
 */
object RestoreCleanup {
  data class Decision(
    /** 復帰後の Mode（RECORDING_* は sessionId が失われているため MONITOR へ降格） */
    val mode: NemlySensorService.Mode,
    /**
     * status=recording の全行を finished 化すべきか。
     * fresh プロセス起動時のみ true（前プロセスの計測行はすべて死亡済み=孤立行）。
     * 同一プロセス内の再 onCreate では生きている計測行を守るため false。
     */
    val closeOrphanRecordings: Boolean,
  )

  fun decide(
    savedModeName: String?,
    autoTrackEnabled: Boolean,
    serviceRunning: Boolean,
  ): Decision {
    val closeOrphans = !serviceRunning
    if (!autoTrackEnabled) {
      return Decision(NemlySensorService.Mode.MANUAL_OFF, closeOrphans)
    }
    val saved = savedModeName?.let { name ->
      try {
        NemlySensorService.Mode.valueOf(name)
      } catch (e: IllegalArgumentException) {
        null
      }
    } ?: NemlySensorService.Mode.MANUAL_OFF
    // RECORDING は sessionId がプロセス死亡で失われ再開不能 → MONITOR へ降格
    //（データゼロ夜率KPI優先: 待機は維持する）
    val mode = when (saved) {
      NemlySensorService.Mode.RECORDING_AUTO, NemlySensorService.Mode.RECORDING_MANUAL ->
        NemlySensorService.Mode.MONITOR
      else -> saved
    }
    return Decision(mode, closeOrphans)
  }
}
