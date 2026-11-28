/**
 * spec §8 の fail判定（事前固定）
 *
 * 判定はこの関数のみで行う（実装者の裁量裁定を禁止するため）。
 * fail 確定後は session を immutable failed として扱い・自動再試行はしない。
 */
import type { FailVerdict, GapInterval } from "./types";
import { STATIONARY_THRESHOLD } from "./windowAggregator";

const MIN_VALID_RATIO = 0.9; // r3 glm#7 で 60%→90%（実機1時間段で校正）
const LONG_GAP_MS = 20 * 60_000; // 20分超の連続欠損
// 恒久値（2026-11-29確定・MLR 3機レビュー・正典進捗追記14）: 机検出ゲート
// （机上94.7%/99.8%=fail実績・3有効夜〔74.1%/73.8%/88.74%〕全pass実績に基づく）
// 限定: 正常88.74%と床落下91.6%の分離マージン2.86ptで0.90が中央付近・算出窓/sensor
// availability依存・88.74%は後半睡眠3h48mの短計測1点（n=1限定）
// 見直しfail条件: 全夜（7h超）の正常睡眠でsleep_window_stationary_rate>0.90の誤fail
// が観測されたら恒久値再校正・机上/枕元置き0.90超のfail実効性を定期監査
const MAX_STATIONARY_RATE = 0.90;
const MAX_NAN_RATE = 0.01;

// 2026-10-31 時間帯制限（バックログP2・常時ON運用対応）: stationary ゲートは
// 睡眠帯（22:00〜08:00・端末ローカル時刻・日跨ぎ）内の窓だけで判定する。
// 昼間の机置き（常時ON運用）で fail が発動しないようにするため。
export const SLEEP_WINDOW_START_HOUR = 22;
export const SLEEP_WINDOW_END_HOUR = 8;

export function isInSleepWindow(tsMs: number): boolean {
  const h = new Date(tsMs).getHours();
  return h >= SLEEP_WINDOW_START_HOUR || h < SLEEP_WINDOW_END_HOUR;
}

export function validateAndJudge(
  series: { samples: unknown[]; gaps: GapInterval[]; validRatio: number },
  expectedWindows: number,
  quality: {
    nanRate: number;
    stationaryRate: number;
    windows?: { tsMs: number; amplitude: number }[];
  }
): FailVerdict {
  const reasons: string[] = [];
  if (series.samples.length === 0) {
    return {
      verdict: "fail",
      reasons: ["zero_samples: 記録が1件も無い（r3 mm#1）"],
      sleepWindowStationaryRate: null,
      stationaryGateActive: false,
    };
  }
  if (series.validRatio < MIN_VALID_RATIO) {
    reasons.push(
      `valid_ratio: ${(series.validRatio * 100).toFixed(1)}% < ${MIN_VALID_RATIO * 100}%`
    );
  }
  for (const g of series.gaps) {
    const durMs = g.end - g.start;
    if (durMs > LONG_GAP_MS) {
      reasons.push(
        `long_gap: ${Math.round(durMs / 60_000)}分の連続欠損（recovery記録なし）`
      );
    } else if (durMs > 0) {
      reasons.push(`short_gap: ${Math.round(durMs / 60_000)}分（条件付き許容・rubric）`);
    }
  }

  // stationary ゲート（時間帯制限: windows 提供時は睡眠帯窓のみで再計算）
  let stationaryGateActive = true; // 既存: ゲート発動フラグ（windows 未指定でも発動する・判定ロジックの一部）
  let sleepWindowGateActive = false; // v4 統計メタ: 睡眠帯窓が存在したか（windows 未指定時 false）
  let sleepWindowStationaryRate: number | null = null;
  let stationaryRate = quality.stationaryRate;
  if (quality.windows) {
    const inSleep = quality.windows.filter((w) => isInSleepWindow(w.tsMs));
    if (inSleep.length === 0) {
      stationaryGateActive = false; // 判定対象なし（昼だけのセッションは stationary で fail しない）
    } else {
      sleepWindowGateActive = true;
      stationaryRate =
        inSleep.filter((w) => w.amplitude < STATIONARY_THRESHOLD).length / inSleep.length;
      sleepWindowStationaryRate = stationaryRate;
    }
  }
  if (stationaryGateActive && stationaryRate > MAX_STATIONARY_RATE) {
    reasons.push(
      `stationary_rate: ${(stationaryRate * 100).toFixed(1)}% > ${MAX_STATIONARY_RATE * 100}%`
    );
  }
  if (quality.nanRate > MAX_NAN_RATE) {
    reasons.push(`nan_rate: ${(quality.nanRate * 100).toFixed(2)}% > ${MAX_NAN_RATE * 100}%`);
  }

  if (reasons.length === 0)
    return { verdict: "pass", sleepWindowStationaryRate, stationaryGateActive: sleepWindowGateActive };
  const hardFail = reasons.some((r) => r.startsWith("long_gap"));
  if (hardFail)
    return { verdict: "fail", reasons, sleepWindowStationaryRate, stationaryGateActive: sleepWindowGateActive };
  // valid_ratio / short_gap / 品質ゲートのみの違反は fail（short_gap 単独なら degraded）
  const onlyShortGap = reasons.every((r) => r.startsWith("short_gap"));
  if (onlyShortGap)
    return { verdict: "degraded_pass", reasons, sleepWindowStationaryRate, stationaryGateActive: sleepWindowGateActive };
  return { verdict: "fail", reasons, sleepWindowStationaryRate, stationaryGateActive: sleepWindowGateActive };
}
