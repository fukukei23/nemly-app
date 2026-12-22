/**
 * importAllPending: 複数 finished 残留の全量回収
 *
 * 背景（2026-12-22 Flip7 実測）: importSensorSession は 1 回で 1 セッションのみ処理し・
 * getPendingSessionId は ORDER BY ended_at_ms DESC LIMIT 1 のため、複数 finished 残留時に
 * ended_at 最新の 1 本しか取り込まれず・残りが finished のまま永久残留した（手動 12-21 分が
 * 12-22 朝の auto 分 import で取り残れ）。本ヘルパーが pending が尽きるまで繰り返し回収する。
 *
 * 停止条件: hasPending()=false / 上限 maxSessions / claimed-by-other（別担当中・再試行は無駄打ち）
 */
import { importSensorSession, type SensorImportResult } from "./sensorImport";

export interface PendingAwareSource {
  /** finished/importing 残留が 1 本でもあるか */
  hasPending(): Promise<boolean>;
}

export async function importAllPendingSessions(
  source: PendingAwareSource & Parameters<typeof importSensorSession>[0],
  maxSessions = 5,
): Promise<SensorImportResult[]> {
  const results: SensorImportResult[] = [];
  for (let i = 0; i < maxSessions; i += 1) {
    if (!(await source.hasPending())) break;
    const res = await importSensorSession(source);
    results.push(res);
    if (res.reasons.includes("claimed-by-other")) break;
  }
  return results;
}
