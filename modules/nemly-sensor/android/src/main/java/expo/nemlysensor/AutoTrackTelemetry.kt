package expo.nemlysensor

/**
 * 破棄テレメトリ（spec §5・JSONL・端末ローカルのみ・外部送信なし・5MBローテーション）
 * 実ファイル出入りは Service 側の Sink 実装（files/autoTrackTelemetry.jsonl）で行う
 */
class AutoTrackTelemetry(private val sink: Sink, private val maxBytes: Long) {
  interface Sink {
    fun append(line: String)
    fun currentSize(): Long
    fun rotate()
  }

  fun logDiscard(startMs: Long, stationaryRates: List<Double>, activityRates: List<Double>) {
    if (sink.currentSize() > maxBytes) sink.rotate()
    val line = "{\"ts\":${System.currentTimeMillis()},\"type\":\"discard\",\"startMs\":$startMs," +
      "\"stationaryRates\":${ratesToJson(stationaryRates)},\"activityRates\":${ratesToJson(activityRates)}}\n"
    sink.append(line)
  }

  fun logEvent(type: String, extra: String = "") {
    if (sink.currentSize() > maxBytes) sink.rotate()
    sink.append("{\"ts\":${System.currentTimeMillis()},\"type\":\"$type\"$extra}\n")
  }

  private fun ratesToJson(v: List<Double>): String = v.joinToString(",", "[", "]") { d -> d.toString() }
}
