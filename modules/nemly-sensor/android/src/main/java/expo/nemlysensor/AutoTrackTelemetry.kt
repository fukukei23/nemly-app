package expo.nemlysensor

/**
 * 自動記録テレメトリ（spec §8・JSONL・端末ローカルのみ・外部送信なし・5MBローテーション・r5）
 * r5: discard型は廃止（破棄機構削除）・auto_start/auto_end/delete 型を新設。
 * auto_endはメタのみ・セッション全区間のseries実値は既存samples DBから朝回収後のCC側集計で構築する
 */
class AutoTrackTelemetry(private val sink: Sink, private val maxBytes: Long) {
  interface Sink {
    fun append(line: String)
    fun currentSize(): Long
    fun rotate()
  }

  /** auto_start: 前置静止15分の静止系列（0/1配列・spec §8 preStationarySeries契約） */
  fun logAutoStart(sessionId: String, preStillSeries: List<Boolean>) {
    if (sink.currentSize() > maxBytes) sink.rotate()
    sink.append("{\"ts\":${System.currentTimeMillis()},\"type\":\"auto_start\",\"sessionId\":\"$sessionId\"," +
      "\"preStationarySeries\":${boolsToJson(preStillSeries)}}\n")
  }

  /** auto_end: メタのみ（endReason・series本体はCC側集計） */
  fun logAutoEnd(sessionId: String, endReason: String) {
    if (sink.currentSize() > maxBytes) sink.rotate()
    sink.append("{\"ts\":${System.currentTimeMillis()},\"type\":\"auto_end\",\"sessionId\":\"$sessionId\",\"endReason\":\"$endReason\"}\n")
  }

  /** delete: 手動削除の監査イベント（週次照合の分母・分子を機械計算可能にする・r5新設） */
  fun logDelete(sessionId: String, origin: String) {
    if (sink.currentSize() > maxBytes) sink.rotate()
    sink.append("{\"ts\":${System.currentTimeMillis()},\"type\":\"delete\",\"sessionId\":\"$sessionId\",\"origin\":\"$origin\"}\n")
  }

  fun logEvent(type: String, extra: String = "") {
    if (sink.currentSize() > maxBytes) sink.rotate()
    sink.append("{\"ts\":${System.currentTimeMillis()},\"type\":\"$type\"$extra}\n")
  }

  private fun boolsToJson(v: List<Boolean>): String = v.joinToString(",", "[", "]") { b -> if (b) "1" else "0" }
}
