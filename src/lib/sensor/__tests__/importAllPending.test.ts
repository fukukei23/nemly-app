/**
 * importAllPendingSessions のテスト
 * 複数 finished 残留時に全量回収する（12-22 Flip7 手動分取り残れ事故の修正・TDD）
 */
import {
  importAllPendingSessions,
  type PendingAwareSource,
} from "../importAllPending";
import type { SensorSeriesSource } from "../sensorImport";
import { generateSyntheticSeries } from "../fakeSensor";
import {
  _resetRepositoryForTest,
  listSessions,
} from "@/lib/repository";

const START = 1_700_000_000_000;

type FakeSession = { id: string; windows: number; gapWindows?: number[] };

/**
 * 複数セッション対応の FakeSource:
 * pullSeries は呼び出しごとにキューの先頭セッションを返す・hasPending はキュー残存で判定
 */
function multiSource(
  sessions: FakeSession[],
): PendingAwareSource & SensorSeriesSource & { pulledIds: string[]; failMarked: string[] } {
  const queue = [...sessions];
  const pulledIds: string[] = [];
  const failMarked: string[] = [];
  const r0 = generateSyntheticSeries({ startMs: START, windows: 60 });
  return {
    pulledIds,
    failMarked,
    async pullSeries() {
      const s = queue.shift();
      if (!s) return { samples: r0.samples, meta: { sessionId: "", startedAtMs: START, endedAtMs: START, endReason: "user_stop", status: "finished" as const } };
      pulledIds.push(s.id);
      const r = generateSyntheticSeries({ startMs: START, windows: s.windows, gapWindows: s.gapWindows });
      return {
        samples: r.samples,
        meta: {
          sessionId: s.id,
          startedAtMs: START,
          endedAtMs: START + s.windows * 10_000,
          endReason: "user_stop",
          status: "finished" as const,
        },
      };
    },
    async hasPending() {
      return queue.length > 0;
    },
    async markImporting() {
      return true;
    },
    async confirmImported() {
      return true;
    },
    async markImportFailed(sessionId: string) {
      failMarked.push(sessionId);
      return true;
    },
  };
}

describe("importAllPendingSessions", () => {
  beforeEach(() => {
    _resetRepositoryForTest();
  });

  it("pending 2本 → 両方 import する（12-22 手動分取り残れ事故の再現修正）", async () => {
    const src = multiSource([
      { id: "s-manual-1", windows: 60 },
      { id: "s-auto-1", windows: 60 },
    ]);
    const results = await importAllPendingSessions(src);
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.verdict === "pass")).toBe(true);
    expect(src.pulledIds).toEqual(["s-manual-1", "s-auto-1"]);
    expect(await listSessions()).toHaveLength(2);
  });

  it("pending 0本 → 空配列・pullSeries を呼ばない", async () => {
    const src = multiSource([]);
    const results = await importAllPendingSessions(src);
    expect(results).toEqual([]);
    expect(src.pulledIds).toEqual([]);
  });

  it("pending 尽きでループ停止（hasPending=false を確認）", async () => {
    const src = multiSource([{ id: "s-1", windows: 60 }]);
    const results = await importAllPendingSessions(src);
    expect(results).toHaveLength(1);
    expect(src.pulledIds).toHaveLength(1);
  });

  it("上限 maxSessions で停止（pending 3本・上限2）", async () => {
    const src = multiSource([
      { id: "s-1", windows: 60 },
      { id: "s-2", windows: 60 },
      { id: "s-3", windows: 60 },
    ]);
    const results = await importAllPendingSessions(src, 2);
    expect(results).toHaveLength(2);
    expect(src.pulledIds).toEqual(["s-1", "s-2"]);
  });

  it("fail セッション混在 → fail 記録後も残りを継続回収する", async () => {
    const src = multiSource([
      { id: "s-fail", windows: 300, gapWindows: Array.from({ length: 125 }, (_, i) => i + 50) },
      { id: "s-pass", windows: 60 },
    ]);
    const results = await importAllPendingSessions(src);
    expect(results.map((r) => r.verdict)).toEqual(["fail", "pass"]);
    expect(src.failMarked).toEqual(["s-fail"]);
    expect(await listSessions()).toHaveLength(1);
  });

  it("fail が1本でも sessionId を持つ pass は保存される（fail 後の継続性）", async () => {
    const src = multiSource([
      { id: "s-fail", windows: 300, gapWindows: Array.from({ length: 125 }, (_, i) => i + 50) },
      { id: "s-pass", windows: 60 },
    ]);
    const results = await importAllPendingSessions(src);
    expect(results[0]!.sessionId).toBeNull();
    expect(results[1]!.sessionId).toBeGreaterThan(0);
  });
});
