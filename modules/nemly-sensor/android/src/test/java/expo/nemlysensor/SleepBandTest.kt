package expo.nemlysensor

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Calendar
import java.util.TimeZone

class SleepBandTest {
  private fun calAt(hour: Int, minute: Int = 0): Long {
    val c = Calendar.getInstance(TimeZone.getTimeZone("Asia/Tokyo"))
    c.set(2026, Calendar.DECEMBER, 20, hour, minute, 0)
    c.set(Calendar.MILLISECOND, 0)
    return c.timeInMillis
  }

  @Test fun `22時は睡眠帯内`() { assertTrue(SleepBand.isInSleepWindow(calAt(22), 22, 8)) }
  @Test fun `23時59分は睡眠帯内`() { assertTrue(SleepBand.isInSleepWindow(calAt(23, 59), 22, 8)) }
  @Test fun `0時は睡眠帯内`() { assertTrue(SleepBand.isInSleepWindow(calAt(0), 22, 8)) }
  @Test fun `7時59分は睡眠帯内`() { assertTrue(SleepBand.isInSleepWindow(calAt(7, 59), 22, 8)) }
  @Test fun `8時は帯外`() { assertFalse(SleepBand.isInSleepWindow(calAt(8), 22, 8)) }
  @Test fun `21時59分は帯外`() { assertFalse(SleepBand.isInSleepWindow(calAt(21, 59), 22, 8)) }
  @Test fun `昼12時は帯外`() { assertFalse(SleepBand.isInSleepWindow(calAt(12), 22, 8)) }
}
