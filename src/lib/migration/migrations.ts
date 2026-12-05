/**
 * migrations 定義 (Nemly)
 *
 * 複製元: microwin-app src/lib/migration/migrations.ts（検証済み framework・2026-10-27）
 * 責務:
 * - user_version + schema_migrations テーブル機構（MicroWin Sprint A Day 4 方式を継承）
 * - v1: sleep_sessions（1晩の記録・スコア・比率）+ sleep_stages（統合ラベル時系列）
 *
 * 設計判断:
 * - 各 migration は { version, name, up, down?, checksum } のオブジェクト
 * - 冪等性のため全 CREATE TABLE は IF NOT EXISTS
 * - sleep_stages.phase は統合ラベル（'DEEP' | 'LIGHT' | 'REM' | 'AWAKE' | 'BROKEN'）:
 *   インポート時の1回判定結果を表示用に格納する（生判定の再計算要件は将来 version で対応）
 */

export interface Migration {
  version: number;
  name: string;
  up: string;
  down?: string;
}

export interface MigrationRow {
  version: number;
  name: string;
  applied_at: string;
  checksum: string;
}

export const SCHEMA_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  checksum TEXT NOT NULL
);
`.trim();

export const V1_DDL = `
CREATE TABLE IF NOT EXISTS sleep_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  sample_count INTEGER NOT NULL,
  deep_ratio REAL NOT NULL,
  light_ratio REAL NOT NULL,
  rem_ratio REAL NOT NULL,
  awake_ratio REAL NOT NULL,
  score INTEGER,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sleep_stages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sleep_sessions(id),
  ts_ms INTEGER NOT NULL,
  phase TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_start ON sleep_sessions(start_ms);
-- UNIQUE: 重複防御を SQLite 側でも担保（InMemory と等価契約・再 import で stages 重複を防ぐ）
CREATE UNIQUE INDEX IF NOT EXISTS idx_stages_session_ts ON sleep_stages(session_id, ts_ms);
`.trim();

export const v1: Migration = {
  version: 1,
  name: "v1: initial schema (sleep_sessions + sleep_stages + indices)",
  up: V1_DDL,
};

/**
 * v2: センサー計測（Phase 2）
 * - amplitude_samples: センサーの10秒振幅系列（session_id+ts_ms で UNIQUE・再取り込みは INSERT OR IGNORE 正常系）
 * - sleep_sessions へのメタ列追加: センサーリンクッションの有効率・欠損区間数・終了理由（spec §4.2・nullable）
 *
 * 契約（MLR r1 or1#2/glm#6 明記）: amplitude_samples.session_id には native_session_id（TEXT・s-xxx）を
 * 格納する。sleep_sessions.id（INTEGER）ではない・校正参照は必ず native_session_id 経由で行う
 * （getVerdictByNativeId / countAmplitudeSamples・数値 id で JOIN すると 0 件になる）
 */
export const V2_DDL = `
CREATE TABLE IF NOT EXISTS amplitude_samples (
  session_id TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  amplitude REAL NOT NULL,
  quality INTEGER NOT NULL,
  PRIMARY KEY (session_id, ts_ms)
);

ALTER TABLE sleep_sessions ADD COLUMN valid_ratio REAL;
ALTER TABLE sleep_sessions ADD COLUMN gap_count INTEGER;
ALTER TABLE sleep_sessions ADD COLUMN end_reason TEXT;
`.trim();

export const v2: Migration = {
  version: 2,
  name: "v2: amplitude_samples + sensor session meta columns",
  up: V2_DDL,
};

/**
 * v3: kill 復旧冪等キー（spec §6 重複防止3層）
 * - sleep_sessions.native_session_id: ネイティブ側セッションID（s-xxx）の永続記録
 * - UNIQUE index: insert 後 kill の次回回収で二重 insert を schema レベルで拒否
 *   （import 処理は native_session_id 事前照合→DuplicateNativeSessionError catch で
 *   already-imported 判定する・INSERT OR IGNORE 不使用）
 */
export const V3_DDL = `
ALTER TABLE sleep_sessions ADD COLUMN native_session_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_native ON sleep_sessions(native_session_id);
`.trim();

export const v3: Migration = {
  version: 3,
  name: "v3: sleep_sessions.native_session_id + UNIQUE index (kill recovery idempotency)",
  up: V3_DDL,
};

/**
 * v4: 統計永続化（L247・pass→purge で校正データが消える構造問題の解消）
 * - sensor_verdicts: failCheck 判定統計スナップショット（fail も記録・native_session_id で 1 行）
 * - 書き込みは INSERT OR IGNORE（初回判定 immutable・r2 判断反転済み）
 * - 設計正典: docs/superpowers/specs/2026-11-25-nemly統計永続化-design.md §4
 * - 校正参照の契約（MLR r3 or2#6）: 閾値再校正は sleep_window_present=1 の行の
 *   sleep_window_stationary_rate のみを母数に使う（stationary_rate は全窓値=昼データ混入防止）
 */
export const V4_DDL = `
CREATE TABLE IF NOT EXISTS sensor_verdicts (
  native_session_id TEXT PRIMARY KEY NOT NULL,
  started_at_ms INTEGER NOT NULL,
  ended_at_ms INTEGER NOT NULL,
  end_reason TEXT,
  verdict TEXT NOT NULL CHECK (verdict IN ('pass','degraded_pass','fail')),
  reasons_json TEXT NOT NULL DEFAULT '[]',
  stationary_rate REAL NOT NULL,
  sleep_window_stationary_rate REAL,
  sleep_window_present INTEGER NOT NULL CHECK (sleep_window_present IN (0, 1)),
  nan_rate REAL NOT NULL,
  valid_ratio REAL NOT NULL,
  expected_windows INTEGER NOT NULL,
  actual_windows INTEGER NOT NULL,
  judged_at TEXT NOT NULL
);
`.trim();

export const v4: Migration = {
  version: 4,
  name: "v4: sensor_verdicts (failCheck 統計永続化・L247)",
  up: V4_DDL,
};

export const ALL_MIGRATIONS: Migration[] = [v1, v2, v3, v4];
