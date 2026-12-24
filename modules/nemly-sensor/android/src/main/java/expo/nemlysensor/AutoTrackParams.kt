package expo.nemlysensor

/**
 * 自動記録パラメータ（spec §10・全て校正対象・SharedPreferences上書き可・r5）
 * r5: 破棄判定/クールダウン/サイクル上限/復活静止は廃止（機構削除に整合）
 * 高活動率しきい値は HIGH_ACTIVITY_RATE_THRESHOLD（本家§3準拠の暫定初期値）として固定・
 * Phase 2校正で SharedPreferences high_activity_threshold 経由で上書きする
 */
data class AutoTrackParams(
  val bandStartHour: Int,
  val bandEndHour: Int,
  val preStillMinutes: Int,
  val highActivityRateThreshold: Double,
  val screenOnWakeMinutes: Int,
) {
  fun interface Store { fun getInt(key: String, def: Int): Int }

  companion object {
    const val HIGH_ACTIVITY_RATE_THRESHOLD_DEFAULT = 0.9 // 5分窓の高活動率 90%（暫定・Phase 2校正）
    const val SCREEN_ON_WAKE_MINUTES_DEFAULT = 8         // 画面ON継続 5-10分の中央値（暫定）

    fun load(store: Store): AutoTrackParams = AutoTrackParams(
      bandStartHour = store.getInt("sleep_band_start", 22),
      bandEndHour = store.getInt("sleep_band_end", 8),
      preStillMinutes = store.getInt("pre_still_minutes", 15),
      // MLR r3 GLM指摘修正: bitsのIntラウンドトリップは上位32bitが失われNaN化するため・
      // 100分率Int（90=0.9）で保存する（校正は SharedPreferences high_activity_threshold_pct 経由）
      highActivityRateThreshold = store.getInt(
        "high_activity_threshold_pct",
        (HIGH_ACTIVITY_RATE_THRESHOLD_DEFAULT * 100).toInt()
      ) / 100.0,
      screenOnWakeMinutes = store.getInt("screen_on_wake_minutes", SCREEN_ON_WAKE_MINUTES_DEFAULT),
    )
  }
}
