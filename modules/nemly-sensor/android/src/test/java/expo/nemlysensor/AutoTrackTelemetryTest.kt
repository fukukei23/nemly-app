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

  @Test fun `auto_startイベントがsessionIdと前置静止系列を含む`() {
    val sink = FakeSink()
    val t = AutoTrackTelemetry(sink, maxBytes = 5_000_000)
    t.logAutoStart("s-1", listOf(true, true, false, true))
    assertEquals(1, sink.lines.size)
    assertTrue(sink.lines[0].contains("\"type\":\"auto_start\""))
    assertTrue(sink.lines[0].contains("\"sessionId\":\"s-1\""))
    assertTrue(sink.lines[0].contains("\"preStationarySeries\":[1,1,0,1]"))
  }

  @Test fun `auto_endイベントがendReasonメタのみを含む（series非搭載契約）`() {
    val sink = FakeSink()
    val t = AutoTrackTelemetry(sink, maxBytes = 5_000_000)
    t.logAutoEnd("s-2", "max_duration")
    assertEquals(1, sink.lines.size)
    assertTrue(sink.lines[0].contains("\"type\":\"auto_end\""))
    assertTrue(sink.lines[0].contains("\"sessionId\":\"s-2\""))
    assertTrue(sink.lines[0].contains("\"endReason\":\"max_duration\""))
    // r5契約: auto_endはメタのみ・series非搭載（CC側集計）
    assertTrue(!sink.lines[0].contains("Series"))
  }

  @Test fun `delete監査イベントがsessionIdとoriginを含む`() {
    val sink = FakeSink()
    val t = AutoTrackTelemetry(sink, maxBytes = 5_000_000)
    t.logDelete("s-3", "auto")
    assertEquals(1, sink.lines.size)
    assertTrue(sink.lines[0].contains("\"type\":\"delete\""))
    assertTrue(sink.lines[0].contains("\"sessionId\":\"s-3\""))
    assertTrue(sink.lines[0].contains("\"origin\":\"auto\""))
  }

  @Test fun `discard型は廃止済み（r5契約）`() {
    // logDiscard は削除済み（コンパイルで保証される・本テストはローテーション継続の検知用）
    val sink = FakeSink()
    val t = AutoTrackTelemetry(sink, maxBytes = 50)
    t.logDelete("s-4", "manual") // 1行目で50超（delete行は75字超）
    t.logDelete("s-5", "manual") // 2行目追記前にローテ
    assertEquals(1, sink.lines.size) // ローテ後は先頭から1行のみ
    assertTrue(sink.currentSize() > 0)
  }
}
