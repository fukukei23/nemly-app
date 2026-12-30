/**
 * 大容量importタイムアウト誤報UX対処（設計v4）。
 * withTimeout は裏の promise を止められないため、タイムアウト後に裏の着地を追跡し
 * 最終着地で1回だけ onSettled を呼ぶ。watchdog（追加 timeoutMs 経過・着地なし）は
 * 打ち切りではなく onWatchdog を1回呼ぶだけ（警告文言の差し替え・lease/phase は保持）。
 */

export type ImportOutcome<T> = { ok: true; results: T } | { ok: false; error: unknown };

/**
 * 裏 promise の着地を単一ハンドラへ集約する。
 * - watchdog は timeoutMs 経過（着地なし）で1回のみ発火し・その後も着地を待ち続ける
 * - onSettled / onWatchdog は例外を握る（tracker から unhandled rejection を出さない）
 * - 着地時に内部タイマーを解放する
 */
export function trackTimedOutImport<T>(
  p: Promise<T>,
  timeoutMs: number,
  onWatchdog: () => void,
  onSettled: (outcome: ImportOutcome<T>) => void,
): void {
  const watchdog = setTimeout(() => {
    // watchdog が例外を投げても最終着地の onSettled は必ず呼ぶ
    try {
      onWatchdog();
    } catch {
      // safe invoke（r3指摘・例外は握る）
    }
  }, timeoutMs);

  // p.then(onOk, onErr) は着地時に1ハンドラのみ走るため finish は最大1回しか呼ばれない
  //（二重着地なしは構造で保証・防御ガードは到達不能コードになるため置かない）
  const finish = (outcome: ImportOutcome<T>) => {
    clearTimeout(watchdog);
    // onSettled は同期throw/async reject双方でも unhandled rejection にしない（設計v4契約）
    Promise.resolve()
      .then(() => onSettled(outcome))
      .catch(() => {});
  };

  p.then(
    (results) => finish({ ok: true, results }),
    (error) => finish({ ok: false, error }),
  );
}
