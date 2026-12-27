import { importSensorSession, type SensorSeriesSource } from "../sensorImport";
import { generateSyntheticSeries } from "../fakeSensor";
import {
  _resetRepositoryForTest,
  _setRepositoryForTest,
  listSessions,
  getVerdictByNativeId,
  countAmplitudeSamples,
  type Repository,
} from "@/lib/repository";

const START = 1_700_000_000_000;

// 孤立行テスト用: restore_demote の meta（endedAtMs=復帰時刻・記録spanから数十日後）
function makeOrphanSource(
  sessionId: string,
  windows: number,
  gapWindows: number[] | undefined,
  restoreDelayMs: number
): SensorSeriesSource {
  const r = generateSyntheticSeries({ startMs: START, windows, gapWindows });
  return {
    async pullSeries() {
      return {
        samples: r.samples,
        meta: {
          sessionId,
          startedAtMs: START,
          endedAtMs: START + windows * 10_000 + restoreDelayMs,
          endReason: "restore_demote",
          status: "finished" as const,
        },
      };
    },
    async markImporting() {
      return true;
    },
    async confirmImported() {
      return true;
    },
    async markImportFailed() {
      return true;
    },
  };
}

function fakeSource(
  windows: number,
  gapWindows?: number[],
  confirmed: string[] = [],
  failMarked: string[] = []
): SensorSeriesSource {
  const r = generateSyntheticSeries({ startMs: START, windows, gapWindows });
  return {
    async pullSeries() {
      return {
        samples: r.samples,
        meta: {
          sessionId: "s-test-1",
          startedAtMs: START,
          endedAtMs: START + windows * 10_000,
          endReason: "user_stop",
          status: "finished" as const,
        },
      };
    },
    async markImporting() {
      return true;
    },
    async confirmImported() {
      confirmed.push("s-test-1");
      return true;
    },
    async markImportFailed() {
      failMarked.push("s-test-1");
      return true;
    },
  };
}

describe("importSensorSession", () => {
  beforeEach(() => {
    _resetRepositoryForTest();
  });

  it("pass 系列 → 解析+保存（source=sensor・60窓）", async () => {
    const res = await importSensorSession(fakeSource(60));
    expect(res.verdict).toBe("pass");
    expect(res.sessionId).toBeGreaterThan(0);
    const all = await listSessions();
    expect(all[0]!.source).toBe("sensor");
    expect(all[0]!.sampleCount).toBe(60);
    expect(all[0]!.endReason).toBe("user_stop");
  });

  it("fail 系列（20分超欠損）→ 保存せず verdict を返す・markImportFailed を呼ぶ（spec §2・status=import_failed で回収対象外へ）", async () => {
    const confirmed: string[] = [];
    const failMarked: string[] = [];
    const res = await importSensorSession(
      fakeSource(
        300,
        Array.from({ length: 125 }, (_, i) => i + 50),
        confirmed,
        failMarked
      )
    );
    expect(res.verdict).toBe("fail");
    expect(res.sessionId).toBeNull();
    expect(await listSessions()).toHaveLength(0);
    expect(failMarked).toEqual(["s-test-1"]);
    expect(confirmed).toEqual([]);
  });

  it("degraded 系列（30分以内の短欠損）→ 保存する（verdict=degraded_pass）", async () => {
    const res = await importSensorSession(fakeSource(100, [40, 41, 42]));
    expect(res.verdict).toBe("degraded_pass");
    expect(res.sessionId).toBeGreaterThan(0);
    expect(res.reasons.some((s) => s.includes("short_gap"))).toBe(true);
  });

  it("空系列 → 沈黙掃除（confirmImported 呼び・sessionId=null・2026-11-03 起動時 pending 掃除用）", async () => {
    const confirmed: string[] = [];
    const source: SensorSeriesSource = {
      async pullSeries() {
        return {
          samples: [],
          meta: {
            sessionId: "s-empty",
            startedAtMs: START,
            endedAtMs: START + 600_000,
            endReason: "auto_timer",
            status: "finished" as const,
          },
        };
      },
      async markImporting() {
        return true;
      },
      async confirmImported() {
        confirmed.push("s-empty");
        return true;
      },
      async markImportFailed() {
        return true;
      },
    };
    const res = await importSensorSession(source);
    expect(res.verdict).toBe("pass");
    expect(res.sessionId).toBeNull();
    expect(res.reasons).toEqual(["empty"]);
    expect(confirmed).toEqual(["s-empty"]);
    expect(await listSessions()).toHaveLength(0);
  });
});

function makeSourceFor(
  sessionId: string,
  windows: number,
  gapWindows?: number[]
): SensorSeriesSource {
  const r = generateSyntheticSeries({ startMs: START, windows, gapWindows });
  return {
    async pullSeries() {
      return {
        samples: r.samples,
        meta: {
          sessionId,
          startedAtMs: START,
          endedAtMs: START + windows * 10_000,
          endReason: "user_stop",
          status: "finished" as const,
        },
      };
    },
    async markImporting() {
      return true;
    },
    async confirmImported() {
      return true;
    },
    async markImportFailed() {
      return true;
    },
  };
}

function makePassSource(sessionId: string): SensorSeriesSource {
  return makeSourceFor(sessionId, 60); // 欠損なし・validRatio=1
}

function makeFailSource(sessionId: string): SensorSeriesSource {
  return makeSourceFor(sessionId, 300, Array.from({ length: 125 }, (_, i) => i + 50)); // 20分超欠損=long_gap fail
}

describe("v4 統計永続化（順序契約 5a・設計 §3）", () => {
  beforeEach(() => {
    _resetRepositoryForTest();
  });

  it("pass 経路で insertSession 前に amplitudes+verdicts が書かれる〔順序契約〕", async () => {
    const source = makePassSource("s-2000");
    await importSensorSession(source);
    expect(await getVerdictByNativeId("s-2000")).not.toBeNull();
    expect(await countAmplitudeSamples("s-2000")).toBeGreaterThan(0);
    // native purge 後も UI DB に生値が残る（本設計の主効果）
  });

  it("fail 経路でも amplitudes+verdicts が書かれる（全判定保存・markImportFailed 前）", async () => {
    const source = makeFailSource("s-2001"); // 20 分超欠損で fail になる系列
    const r = await importSensorSession(source);
    expect(r.verdict).toBe("fail");
    expect((await getVerdictByNativeId("s-2001"))?.verdict).toBe("fail");
    expect(await countAmplitudeSamples("s-2001")).toBeGreaterThan(0);
  });

  it("already-imported / empty ショートカットでは書かれない", async () => {
    // 先に 1 回 import しておく
    await importSensorSession(makePassSource("s-2002"));
    const rowsBefore = await countAmplitudeSamples("s-2002");
    // pullSeries が空を返すケース（既に purge 済み）→ empty ショートカット
    const emptySource = makePassSource("s-2002");
    emptySource.pullSeries = async () => ({
      samples: [],
      meta: { sessionId: "s-2002", startedAtMs: 1, endedAtMs: 2, endReason: "user_stop", status: "finished" },
    });
    await importSensorSession(emptySource);
    expect(await countAmplitudeSamples("s-2002")).toBe(rowsBefore); // 増えない
  });

  it("catch 経路では amplitudes も verdicts も書かれない（2 値化）", async () => {
    const source = makePassSource("s-2003");
    source.markImporting = async () => {
      throw new Error("kill before artifacts"); // 5a 前に中断
    };
    await expect(importSensorSession(source)).rejects.toThrow();
    expect(await getVerdictByNativeId("s-2003")).toBeNull();
    expect(await countAmplitudeSamples("s-2003")).toBe(0);
  });

  it("kill 経路④: insertSession 後 kill → 再回収で already-imported・生値は初回に保存済み", async () => {
    const source = makePassSource("s-2004");
    // 初回: confirmImported で kill 相当（throw）→ insertSession は成功済み・artifacts も 5a で書かれている
    const originalConfirm = source.confirmImported;
    source.confirmImported = async () => {
      throw new Error("kill after insertSession");
    };
    await expect(importSensorSession(source)).rejects.toThrow();
    expect(await countAmplitudeSamples("s-2004")).toBeGreaterThan(0); // 生値は既に UI DB
    // 再回収（confirmImported を正常に戻す）→ already-imported ショートカットが走る
    source.confirmImported = originalConfirm;
    const r = await importSensorSession(source);
    expect(r.reasons).toContain("already-imported");
    // 生値は初回のまま（増えない）・verdict も初回のまま
    const n = await countAmplitudeSamples("s-2004");
    const v = await getVerdictByNativeId("s-2004");
    await importSensorSession(source);
    expect(await countAmplitudeSamples("s-2004")).toBe(n);
    expect(await getVerdictByNativeId("s-2004")).toEqual(v);
  });

  it("冪等性: 同一セッション再 import で verdicts 全カラム不変（judged_at 含む・r2 glm#1）", async () => {
    const source = makePassSource("s-2005");
    await importSensorSession(source);
    const v1 = await getVerdictByNativeId("s-2005");
    // native purge 後の再回収をシミュレート（pullSeries を空にする=already-imported 経路）
    const src2 = makePassSource("s-2005");
    src2.pullSeries = async () => ({
      samples: [],
      meta: { sessionId: "s-2005", startedAtMs: 1, endedAtMs: 2, endReason: "user_stop", status: "finished" },
    });
    await importSensorSession(src2);
    expect(await getVerdictByNativeId("s-2005")).toEqual(v1);
  });

  it("値不一致検知: 既存 verdict と異なる判定の再 import で上書きせず警告を出す〔RM-2〕", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    // 初回: fail 系列で import（fail は sleep_sessions に insert されないため
    // native samples 残存=再回収可能な状態・spec §2）
    await importSensorSession(makeFailSource("s-2006"));
    const v1 = await getVerdictByNativeId("s-2006");
    // 再回収で判定が変わるケースを模擬（実機では閾値変更後の再判定等・RM-2）:
    // 同一 sessionId で pass 判定になる別系列を import する
    //（already-imported ショートカットは sleep_sessions 行がある場合のみ走るため通過）
    const betterSource = makePassSource("s-2006");
    await importSensorSession(betterSource);
    const v2 = await getVerdictByNativeId("s-2006");
    expect(v2).toEqual(v1); // 上書きされない
    expect(warnSpy).toHaveBeenCalled(); // 警告ログ
    warnSpy.mockRestore();
  });

  it("saveImportArtifacts 失敗時は catch で markImportFailed が呼ばれ・artifacts は書かれない〔MLR r1 or1#6・ディスクフル等の注入〕", async () => {
    let markFailedCalls = 0;
    const throwingRepo: Repository = {
      insertSession: async () => 1,
      listSessions: async () => [],
      getSessionStages: async () => [],
      deleteSession: async () => {},
      countSessions: async () => 0,
      getSessionIdByNativeId: async () => null,
      saveImportArtifacts: async () => {
        throw new Error("disk full");
      },
      getVerdictByNativeId: async () => null,
      countAmplitudeSamples: async () => 0,
    };
    _setRepositoryForTest(throwingRepo);
    const source = makePassSource("s-2007");
    source.markImportFailed = async () => {
      markFailedCalls++;
      return true;
    };
    await expect(importSensorSession(source)).rejects.toThrow("disk full");
    expect(markFailedCalls).toBe(1);
    expect(await getVerdictByNativeId("s-2007")).toBeNull();
    expect(await countAmplitudeSamples("s-2007")).toBe(0);
    _resetRepositoryForTest();
  });

  it("catch 内 markImportFailed 自体が失敗しても元例外が再throwされる〔MLR r2 gemini#3〕", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    // saveImportArtifacts を throw させる（artifacts 未保存=markImportFailed が呼ばれる経路）
    const spyRepo: Repository = {
      insertSession: async () => 1,
      listSessions: async () => [],
      getSessionStages: async () => [],
      deleteSession: async () => {},
      countSessions: async () => 0,
      getSessionIdByNativeId: async () => null,
      saveImportArtifacts: async () => {
        throw new Error("disk full");
      },
      getVerdictByNativeId: async () => null,
      countAmplitudeSamples: async () => 0,
    };
    _setRepositoryForTest(spyRepo);
    const source = makePassSource("s-2008");
    source.markImportFailed = async () => {
      throw new Error("markImportFailed 失敗");
    };
    // 元例外（disk full）が再throwされる（markImportFailed の例外で上書きされない）
    await expect(importSensorSession(source)).rejects.toThrow("disk full");
    expect(warnSpy).toHaveBeenCalled(); // markImportFailed 失敗の警告ログ
    warnSpy.mockRestore();
    _resetRepositoryForTest();
  });

  it("承認事項A: artifacts 保存後の insertSession 失敗では markImportFailed を呼ばず再回収可能〔(a)案〕", async () => {
    let markFailedCalls = 0;
    const insertFailRepo: Repository = {
      insertSession: async () => {
        throw new Error("insertSession 失敗");
      },
      listSessions: async () => [],
      getSessionStages: async () => [],
      deleteSession: async () => {},
      countSessions: async () => 0,
      getSessionIdByNativeId: async () => null,
      saveImportArtifacts: async () => {}, // 5a 成功
      getVerdictByNativeId: async () => null,
      countAmplitudeSamples: async () => 0,
    };
    _setRepositoryForTest(insertFailRepo);
    const source = makePassSource("s-2009");
    source.markImportFailed = async () => {
      markFailedCalls++;
      return true;
    };
    // artifacts 保存済みの失敗=finished/importing 維持（再回収可能・INSERT OR IGNORE で冪等回復）
    await expect(importSensorSession(source)).rejects.toThrow("insertSession 失敗");
    expect(markFailedCalls).toBe(0); // import_failed に遷移しない
    _resetRepositoryForTest();
  });

  it("承認事項A回復経路: artifacts 保存後 insertSession 失敗→再回収で sleep_sessions 復元〔MLR r3 or1#6〕", async () => {
    // 初回: insertSession が失敗する repo（artifacts は保存成功=5a 済み・importing 維持）
    const failOnceRepo: Repository = {
      insertSession: async () => {
        throw new Error("simulated db failure");
      },
      listSessions: async () => [],
      getSessionStages: async () => [],
      deleteSession: async () => {},
      countSessions: async () => 0,
      getSessionIdByNativeId: async () => null,
      saveImportArtifacts: async () => {},
      getVerdictByNativeId: async () => null,
      countAmplitudeSamples: async () => 0,
    };
    _setRepositoryForTest(failOnceRepo);
    const source = makePassSource("s-2010");
    await expect(importSensorSession(source)).rejects.toThrow("simulated db failure");
    // 再回収（insertSession 正常の repo に差し替え）→ 事前照合 null→再判定→
    // artifacts（INSERT OR IGNORE で冪等）→insertSession 成功→confirmImported
    const recoveredRepo: Repository = {
      insertSession: async () => 42,
      listSessions: async () => [],
      getSessionStages: async () => [],
      deleteSession: async () => {},
      countSessions: async () => 1,
      getSessionIdByNativeId: async () => null,
      saveImportArtifacts: async () => {},
      getVerdictByNativeId: async () => null,
      countAmplitudeSamples: async () => 0,
    };
    _setRepositoryForTest(recoveredRepo);
    const r = await importSensorSession(source);
    expect(r.sessionId).toBe(42);
    expect(r.verdict).toBe("pass");
    expect(r.reasons).toEqual([]);
    _resetRepositoryForTest();
  });
});

describe("孤立行の期待窓切替（restore_demote・2026-12-27 failCheck窓設計・MLR改訂案）", () => {
  beforeEach(() => {
    _resetRepositoryForTest();
  });

  it("(a) restore_demote+1夜分連続サンプル → span clip で pass（孤立30日でも回収される）", async () => {
    const DAY_MS = 86_400_000;
    const source = makeOrphanSource("s-orphan-1", 360, undefined, 30 * DAY_MS);
    const res = await importSensorSession(source);
    expect(res.verdict).toBe("pass");
    expect(res.sessionId).toBeGreaterThan(0);
    // verdict 記録の expected_windows は clip 後の値（span から算出・復帰時刻ベースではない）
    const v = await getVerdictByNativeId("s-orphan-1");
    expect(v?.expectedWindows).toBe(359); // (samples[last]-samples[0])/10s
    expect(v?.endReason).toBe("restore_demote"); // 監査: 切替根拠は end_reason から復元可能
  });

  it("(b) restore_demote+記録span内に20分超欠損 → hard fail 維持（品質ゲートは弱まらない）", async () => {
    const source = makeOrphanSource(
      "s-orphan-2",
      360,
      Array.from({ length: 125 }, (_, i) => i + 50),
      30 * 86_400_000
    );
    const res = await importSensorSession(source);
    expect(res.verdict).toBe("fail");
    expect(res.reasons.some((s) => s.startsWith("long_gap"))).toBe(true);
    expect(await listSessions()).toHaveLength(0);
  });

  it("(c) 通常セッション（user_stop）は現行計算のまま（切替無効の回帰）", async () => {
    const res = await importSensorSession(makePassSource("s-orphan-3"));
    expect(res.verdict).toBe("pass");
    const v = await getVerdictByNativeId("s-orphan-3");
    expect(v?.expectedWindows).toBe(60); // meta開始〜終了ベース（=span・切替の影響なし）
    expect(v?.endReason).toBe("user_stop");
  });

  it("(d) restore_demote+空系列 → 既存 empty 経路のまま（confirmImported・insert されない）", async () => {
    const confirmed: string[] = [];
    const source = makeOrphanSource("s-orphan-4", 0, undefined, 30 * 86_400_000);
    // windows=0 → generateSyntheticSeries は空系列を返す
    source.pullSeries = async () => ({
      samples: [],
      meta: {
        sessionId: "s-orphan-4",
        startedAtMs: START,
        endedAtMs: START + 30 * 86_400_000,
        endReason: "restore_demote",
        status: "finished" as const,
      },
    });
    source.confirmImported = async () => {
      confirmed.push("s-orphan-4");
      return true;
    };
    const res = await importSensorSession(source);
    expect(res.verdict).toBe("pass");
    expect(res.reasons).toEqual(["empty"]);
    expect(confirmed).toEqual(["s-orphan-4"]);
    expect(await listSessions()).toHaveLength(0);
  });

  it("(e) 単一サンプル（span=0）→ 切替不適用（ガード）→現行計算で fail側に倒れる〔自己点検・M1/R7〕", async () => {
    const r = generateSyntheticSeries({ startMs: START, windows: 1 });
    const source = makeOrphanSource("s-orphan-5", 1, undefined, 30 * 86_400_000);
    const res = await importSensorSession(source);
    // span=0 はガードで切替不可 → 現行計算（復帰時刻ベースの爆発窓）→ validRatio≈0 → fail
    expect(res.verdict).toBe("fail");
    expect(res.sessionId).toBeNull();
    expect(r.samples).toHaveLength(1);
  });

  it("(e2) 微小span（5窓=50秒・18窓未満）→ 切替不適用で fail側に倒れる〔自己点検・validRatio=1抜け穴対策〕", async () => {
    const source = makeOrphanSource("s-orphan-6", 5, undefined, 30 * 86_400_000);
    const res = await importSensorSession(source);
    // 5窓を切替すると expectedWindows=4 → validRatio=1.25 で pass してしまう
    // → ガード（clip後期待窓≥18窓）で切替しない → 現行計算の爆発窓で fail
    expect(res.verdict).toBe("fail");
    expect(await listSessions()).toHaveLength(0);
  });

  it("(f) タイムベース整合: samples が meta 区間内に収る（bridge整合テスト・MLR改訂案堅牢化7）", async () => {
    const r = generateSyntheticSeries({ startMs: START, windows: 60 });
    const meta = {
      sessionId: "s-orphan-7",
      startedAtMs: START,
      endedAtMs: START + 60 * 10_000,
      endReason: "user_stop",
      status: "finished" as const,
    };
    expect(r.samples[0]!.tsMs).toBeGreaterThanOrEqual(meta.startedAtMs);
    expect(r.samples[r.samples.length - 1]!.tsMs).toBeLessThan(meta.endedAtMs);
    expect(r.samples).toHaveLength(60);
  });

  it("(g) 実データ規模fixture: 8,517サンプル孤立行〔2026-12-27 Flip7実測8.5k件相当〕→ span clip で回収される", async () => {
    // 実データ: started 2026-11-08・samples span≈23.7h（85,220,000ms=8,522窓）・8,517サンプル
    const source = makeOrphanSource("s-orphan-8", 8_522, [10, 500, 3000], 45 * 86_400_000);
    const res = await importSensorSession(source);
    // 欠損3窓（短欠損のみ・20分超無し）→ validRatio 8519/8521 → degraded_pass/pass
    expect(res.verdict === "pass" || res.verdict === "degraded_pass").toBe(true);
    expect(res.sessionId).toBeGreaterThan(0);
    const v = await getVerdictByNativeId("s-orphan-8");
    expect(v?.expectedWindows).toBe(8_521);
    expect(v?.actualWindows).toBe(8_519);
  });
});

