/**
 * Nemly SQLiteRepository
 *
 * 複製元: microwin-app src/lib/sqliteRepository.ts（構造継承・2026-10-27）
 *
 * 責務:
 * - expo-sqlite (async API) を使った実データ永続化
 * - 初期化は migration framework（migrationRunner + SQLiteAdapter）経由
 * - 並行実行防御: initializeSqliteRepositoryAsync は singleton promise で
 *   複数回呼んでも open は 1 回（複製元 MLR r3 GLM-1 指摘の対策を踏襲）
 *
 * 注意:
 * - jest 環境では expo-sqlite の native module が読めないため、
 *   initializeSqliteRepositoryAsync は遅延 require を使用する
 *   （SQLiteRepository クラス自体は db/adapter 注入で jest テスト可能）
 * - insertSession は session と stages を同一トランザクションで保存
 *   （部分保存 = stages 無しの孤立 session を防ぐ・migrationRunner と同一契約）
 */

import type {
  AmplitudeSampleRow,
  Repository,
  SessionRecord,
  SleepStageRow,
  VerdictRecord,
} from "./repository";
import { DuplicateNativeSessionError, _setRepositoryForTest } from "./repository";
import { ALL_MIGRATIONS } from "./migration/migrations";
import { migrationRunner } from "./migration/migrationRunner";
import { createExpoSqliteAdapter, type SQLiteAdapter } from "./migration/sqliteAdapter";
import { nativeLogTelemetryDelete } from "./sensor/nativeSource";

const SESSION_COLS = "id, start_ms, end_ms, sample_count, deep_ratio, light_ratio, rem_ratio, awake_ratio, score, source, created_at, valid_ratio, gap_count, end_reason, native_session_id, origin";

/** RM-2 比較用: reasons を順序非依存に正規化する（MLR r1 or1#3・判定改版での順序変化で誤警告しない） */
function normReasonsJson(raw: unknown): string {
  try {
    const arr = Array.isArray(raw) ? raw : JSON.parse(String(raw));
    return JSON.stringify([...arr].sort());
  } catch {
    return typeof raw === "string" ? raw : JSON.stringify(raw);
  }
}

function rowToSession(row: any): SessionRecord {
  return {
    id: row.id,
    startMs: row.start_ms,
    endMs: row.end_ms,
    sampleCount: row.sample_count,
    deepRatio: row.deep_ratio,
    lightRatio: row.light_ratio,
    remRatio: row.rem_ratio,
    awakeRatio: row.awake_ratio,
    score: row.score,
    source: row.source,
    createdAt: row.created_at,
    validRatio: row.valid_ratio ?? undefined,
    gapCount: row.gap_count ?? undefined,
    endReason: row.end_reason ?? undefined,
    nativeSessionId: row.native_session_id ?? undefined,
    origin: row.origin ?? undefined,
  };
}

export class SQLiteRepository implements Repository {
  private db: any; // SQLiteDatabase (expo-sqlite) — 型は native module
  private ready: Promise<void>;

  constructor(database: any, adapter: SQLiteAdapter = createExpoSqliteAdapter()) {
    this.db = database;
    this.ready = migrationRunner.run(database, ALL_MIGRATIONS, adapter);
  }

  async insertSession(session: SessionRecord, stages: SleepStageRow[]): Promise<number> {
    await this.ready;
    // spec §6①事前照合: 同一 native_session_id の既存行があれば UNIQUE 例外の前に
    // DuplicateNativeSessionError として正規化する（import 側は catch で
    // already-imported 判定・INSERT OR IGNORE 不使用＝conflict が成功に化けない契約）
    if (session.nativeSessionId !== undefined) {
      const existing = await this.getSessionIdByNativeId(session.nativeSessionId);
      if (existing !== null) throw new DuplicateNativeSessionError(session.nativeSessionId);
    }
    // session と stages を同一トランザクションで保存（stages INSERT 失敗で
    // 孤立 session が残る部分保存を防ぐ・migrationRunner と同一契約）。
    // SDK57 契約: tx 内のクエリは txn オブジェクトで実行必須。
    return this.db.withExclusiveTransactionAsync(async (tx: any) => {
      const result = await tx.runAsync(
        "INSERT INTO sleep_sessions (start_ms, end_ms, sample_count, deep_ratio, light_ratio, rem_ratio, awake_ratio, score, source, created_at, valid_ratio, gap_count, end_reason, native_session_id, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          session.startMs,
          session.endMs,
          session.sampleCount,
          session.deepRatio,
          session.lightRatio,
          session.remRatio,
          session.awakeRatio,
          session.score,
          session.source,
          session.createdAt,
          session.validRatio ?? null,
          session.gapCount ?? null,
          session.endReason ?? null,
          session.nativeSessionId ?? null,
          session.origin ?? null,
        ]
      );
      const insertedId = result.lastInsertRowId as number;
      for (const stage of stages) {
        // INSERT OR IGNORE: UNIQUE(session_id, ts_ms) 違反を冪等に無視。
        // 契約=first-wins（先着行を保持・後着を捨てる・InMemory の seen.has と同一挙動）。
        // 同一 session 内では1判定パイプラインで1tsに1phase のため矛盾行は発生しない。
        await tx.runAsync(
          "INSERT OR IGNORE INTO sleep_stages (session_id, ts_ms, phase) VALUES (?, ?, ?)",
          [insertedId, stage.tsMs, stage.phase]
        );
      }
      return insertedId;
    });
  }

  async listSessions(): Promise<SessionRecord[]> {
    await this.ready;
    const rows = await this.db.getAllAsync(
      `SELECT ${SESSION_COLS} FROM sleep_sessions ORDER BY start_ms DESC`
    );
    return (rows as any[]).map(rowToSession);
  }

  async getSessionStages(sessionId: number): Promise<SleepStageRow[]> {
    await this.ready;
    const rows = await this.db.getAllAsync(
      "SELECT ts_ms, phase FROM sleep_stages WHERE session_id = ? ORDER BY ts_ms",
      [sessionId]
    );
    return (rows as { ts_ms: number; phase: SleepStageRow["phase"] }[]).map((r) => ({
      tsMs: r.ts_ms,
      phase: r.phase,
    }));
  }

  async deleteSession(sessionId: number): Promise<void> {
    await this.ready;
    // native_session_id/origin を先に取得（verdicts/amplitudes の削除キー+削除監査・tx 外取得）
    const row = await this.db.getFirstAsync(
      "SELECT native_session_id, origin FROM sleep_sessions WHERE id = ?",
      [sessionId]
    );
    const nativeId =
      (row as { native_session_id: string | null; origin?: string | null } | null)?.native_session_id ?? null;
    const origin =
      (row as { native_session_id: string | null; origin?: string | null } | null)?.origin ?? "manual";
    await this.db.withExclusiveTransactionAsync(async (tx: any) => {
      // 校正データも追従削除（SQLiteと等価契約・MLR r2 glm#3 承認事項B・(a)案）:
      // 削除された夜は校正対象から除外する（間違った記録の校正汚染を防ぐ・データ最小化）
      if (nativeId) {
        await tx.runAsync("DELETE FROM sensor_verdicts WHERE native_session_id = ?", [nativeId]);
        await tx.runAsync("DELETE FROM amplitude_samples WHERE session_id = ?", [nativeId]);
      }
      await tx.runAsync("DELETE FROM sleep_stages WHERE session_id = ?", [sessionId]);
      await tx.runAsync("DELETE FROM sleep_sessions WHERE id = ?", [sessionId]);
    });
    // r5: 削除監査イベント（spec §8 delete型・週次照合の機械化・best-effort）
    nativeLogTelemetryDelete(String(sessionId), origin);
  }

  async countSessions(): Promise<number> {
    await this.ready;
    const result = await this.db.getFirstAsync(
      "SELECT COUNT(*) AS n FROM sleep_sessions"
    );
    const r = result as { n: number } | null;
    return r?.n ?? 0;
  }

  async getSessionIdByNativeId(nativeSessionId: string): Promise<number | null> {
    await this.ready;
    const rows = await this.db.getAllAsync(
      "SELECT id, native_session_id FROM sleep_sessions WHERE native_session_id = ?",
      [nativeSessionId]
    );
    const first = (rows as any[])[0];
    return first?.id ?? null;
  }

  async saveImportArtifacts(verdict: VerdictRecord, samples: AmplitudeSampleRow[]): Promise<void> {
    await this.ready;
    await this.db.withExclusiveTransactionAsync(async (tx: any) => {
      // verdicts: INSERT OR IGNORE（初回のみ記録・r2 判断反転）
      await tx.runAsync(
        `INSERT OR IGNORE INTO sensor_verdicts (
           native_session_id, started_at_ms, ended_at_ms, end_reason, verdict, reasons_json,
           stationary_rate, sleep_window_stationary_rate, sleep_window_present,
           nan_rate, valid_ratio, expected_windows, actual_windows, judged_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          verdict.nativeSessionId,
          verdict.startedAtMs,
          verdict.endedAtMs,
          verdict.endReason,
          verdict.verdict,
          JSON.stringify(verdict.reasons),
          verdict.stationaryRate,
          verdict.sleepWindowStationaryRate,
          verdict.sleepWindowPresent ? 1 : 0,
          verdict.nanRate,
          verdict.validRatio,
          verdict.expectedWindows,
          verdict.actualWindows,
          verdict.judgedAt,
        ]
      );
      // 値不一致検知（RM-2: 既存行と比較・judged_at は非決定カラムなので除外・上書きはしない）
      const existing = await tx.getFirstAsync(
        `SELECT * FROM sensor_verdicts WHERE native_session_id = ?`,
        [verdict.nativeSessionId]
      );
      if (existing) {
        const prev = {
          startedAtMs: existing.started_at_ms,
          endedAtMs: existing.ended_at_ms,
          endReason: existing.end_reason,
          verdict: existing.verdict,
          reasons: existing.reasons_json,
          stationaryRate: existing.stationary_rate,
          sleepWindowStationaryRate: existing.sleep_window_stationary_rate,
          sleepWindowPresent: existing.sleep_window_present,
          nanRate: existing.nan_rate,
          validRatio: existing.valid_ratio,
          expectedWindows: existing.expected_windows,
          actualWindows: existing.actual_windows,
        };
        const next = {
          startedAtMs: verdict.startedAtMs,
          endedAtMs: verdict.endedAtMs,
          endReason: verdict.endReason,
          verdict: verdict.verdict,
          reasons: JSON.stringify(verdict.reasons),
          stationaryRate: verdict.stationaryRate,
          sleepWindowStationaryRate: verdict.sleepWindowStationaryRate,
          sleepWindowPresent: verdict.sleepWindowPresent ? 1 : 0,
          nanRate: verdict.nanRate,
          validRatio: verdict.validRatio,
          expectedWindows: verdict.expectedWindows,
          actualWindows: verdict.actualWindows,
        };
        const prevNorm = { ...prev, reasons: normReasonsJson(prev.reasons) };
        const nextNorm = { ...next, reasons: normReasonsJson(next.reasons) };
        if (JSON.stringify(prevNorm) !== JSON.stringify(nextNorm)) {
          console.warn(
            `[v4] verdict mismatch on re-import: ${verdict.nativeSessionId}（既存行を保持・上書きしない）`
          );
        }
      }
      // amplitudes: 複数VALUESバッチ INSERT OR IGNORE（(session_id, ts_ms) UNIQUE・
      // session_id=native_session_id 統一）。1行1クエリの逐次INSERTは実機で59,544行が
      // bridgeラウンドトリップ59.5k回になりタイムアウト超過した（2026-12-27 id25実測・
      // 01_DECISIONS/nemly-app/2026-12-27_大規模セッションimportハンク判定完遂と実機回収実測.md）。
      // 変数上限ガード: 1クエリあたり 行数×4列=400変数 ≤ SQLite既定上限999。
      // BATCH_ROWSや列数を変更する時はこの積が999以下であることを必ず確認する（MLR 2026-12-28 GLM#2/OR2#4）
      const BATCH_ROWS = 100;
      for (let i = 0; i < samples.length; i += BATCH_ROWS) {
        const chunk = samples.slice(i, i + BATCH_ROWS);
        const placeholders = chunk
          .map(() => "(?, ?, ?, ?)")
          .join(", ");
        const params: any[] = [];
        for (const s of chunk) {
          params.push(verdict.nativeSessionId, s.tsMs, s.amplitude, s.quality);
        }
        await tx.runAsync(
          `INSERT OR IGNORE INTO amplitude_samples (session_id, ts_ms, amplitude, quality) VALUES ${placeholders}`,
          params
        );
      }
    });
  }

  async getVerdictByNativeId(nativeSessionId: string): Promise<VerdictRecord | null> {
    await this.ready;
    const row = await this.db.getFirstAsync(
      `SELECT * FROM sensor_verdicts WHERE native_session_id = ?`,
      [nativeSessionId]
    );
    if (!row) return null;
    return {
      nativeSessionId: row.native_session_id,
      startedAtMs: row.started_at_ms,
      endedAtMs: row.ended_at_ms,
      endReason: row.end_reason,
      verdict: row.verdict,
      reasons: JSON.parse(row.reasons_json ?? "[]"),
      stationaryRate: row.stationary_rate,
      sleepWindowStationaryRate: row.sleep_window_stationary_rate,
      sleepWindowPresent: row.sleep_window_present === 1,
      nanRate: row.nan_rate,
      validRatio: row.valid_ratio,
      expectedWindows: row.expected_windows,
      actualWindows: row.actual_windows,
      judgedAt: row.judged_at,
    };
  }

  async countAmplitudeSamples(nativeSessionId: string): Promise<number> {
    await this.ready;
    const row = await this.db.getFirstAsync(
      `SELECT COUNT(*) AS n FROM amplitude_samples WHERE session_id = ?`,
      [nativeSessionId]
    );
    return row ? Number(row.n) : 0;
  }
}

// ============================================================
// 並行実行防御付き初期化（実機用・複製元 MLR r3 GLM-1 を踏襲）
// ============================================================

let sqliteInitPromise: Promise<void> | null = null;

/**
 * 実機用初期化: openDatabaseAsync → SQLiteRepository（migration framework 経由）
 * → repository.ts の activeRepository へ設定。
 * singleton promise のため React StrictMode の二重実行でも open は 1 回。
 */
export function initializeSqliteRepositoryAsync(
  dbName: string = "nemly.db",
  adapter?: SQLiteAdapter
): Promise<void> {
  if (sqliteInitPromise) return sqliteInitPromise;
  sqliteInitPromise = (async () => {
    // 遅延 require: モジュール top-level import すると jest 環境で expo-sqlite 解決に失敗する
    const SQLite = require("expo-sqlite") as typeof import("expo-sqlite");
    const db = await SQLite.openDatabaseAsync(dbName);
    _setRepositoryForTest(new SQLiteRepository(db, adapter));
  })();
  // 失敗も singleton にキャッシュすると再起動まで復旧不能（MLR r1 GLM 指摘）:
  // rejected promise を握らずリセットして次回呼出で再初期化できるようにする
  sqliteInitPromise.catch(() => {
    sqliteInitPromise = null;
  });
  return sqliteInitPromise;
}

/** テスト用: singleton promise のリセット */
export function _resetSqliteInitForTest(): void {
  sqliteInitPromise = null;
}
