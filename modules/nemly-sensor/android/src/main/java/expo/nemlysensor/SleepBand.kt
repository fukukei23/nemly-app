package expo.nemlysensor

import java.util.Calendar

/** 睡眠帯判定（spec §4・failCheck.ts SLEEP_WINDOW_* と同一定義・日跨ぎ対応） */
object SleepBand {
  fun hourOf(epochMs: Long): Int {
    val c = Calendar.getInstance()
    c.timeInMillis = epochMs
    return c.get(Calendar.HOUR_OF_DAY)
  }

  /** startHour=22・endHour=8 の帯内なら true（startHour >= endHour の日跨ぎ構成を想定） */
  fun isInSleepWindow(epochMs: Long, startHour: Int, endHour: Int): Boolean {
    val h = hourOf(epochMs)
    return if (startHour >= endHour) h >= startHour || h < endHour else h in startHour until endHour
  }
}
