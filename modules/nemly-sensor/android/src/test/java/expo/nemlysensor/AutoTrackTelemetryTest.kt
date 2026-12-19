package expo.nemlysensor

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AutoTrackTelemetryTest {
  private class FakeSink : AutoTrackTelemetry.Sink {
    val lines = mutableListOf<String>()
    var size = 0L
    override fun append(line: String) { lines.add(line); size += line.length }
    override fun currentSize(): Long = size
    override fun rotate() { lines.clear(); size = 0 }
  }

  @Test fun `破棄イベントが1行JSONで出る`() {
    val sink = FakeSink()
    val t = AutoTrackTelemetry(sink, maxBytes = 5_000_000)
    t.logDiscard(startMs = 1000, stationaryRates = listOf(1.0, 1.0, 0.5), activityRates = listOf(0.0, 0.1))
    assertEquals(1, sink.lines.size)
    assertTrue(sink.lines[0].contains("\"type\":\"discard\""))
    assertTrue(sink.lines[0].contains("\"startMs\":1000"))
  }

  @Test fun `上限超過でローテーションする`() {
    val sink = FakeSink()
    val t = AutoTrackTelemetry(sink, maxBytes = 50)
    t.logDiscard(1, listOf(1.0), listOf(0.0))
    t.logDiscard(2, listOf(1.0), listOf(0.0)) // 1行目で50超→2行目追記前にローテ
    assertEquals(1, sink.lines.size) // ローテ後は先頭から1行のみ
    assertTrue(sink.currentSize() > 0)
  }
}
