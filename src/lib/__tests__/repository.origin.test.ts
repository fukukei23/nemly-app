import { importSensorSession, type SensorSeriesSource } from "@/lib/sensor/sensorImport";
import { generateSyntheticSeries } from "@/lib/sensor/fakeSensor";
import { _resetRepositoryForTest, listSessions } from "@/lib/repository";

const START = 1_700_000_000_000;

/** native 側 origin（sleep_sessions.origin 列の伝播元）を差し込む fake source */
function fakeSourceWithOrigin(origin: "auto" | "manual"): SensorSeriesSource {
  const r = generateSyntheticSeries({ startMs: START, windows: 60 });
  return {
    async pullSeries() {
      return {
        samples: r.samples,
        meta: {
          sessionId: "s-orig-1",
          startedAtMs: START,
          endedAtMs: START + 600_000,
          endReason: "user_stop",
          status: "finished" as const,
          origin,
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

describe("origin contract", () => {
  beforeEach(() => {
    _resetRepositoryForTest();
  });

  it("import後の sleep_sessions.origin に native の origin='auto' が入る", async () => {
    await importSensorSession(fakeSourceWithOrigin("auto"));
    const all = await listSessions();
    expect(all[0]!.origin).toBe("auto");
  });

  it("手動開始の sleep_sessions.origin は 'manual'", async () => {
    await importSensorSession(fakeSourceWithOrigin("manual"));
    const all = await listSessions();
    expect(all[0]!.origin).toBe("manual");
  });
});
