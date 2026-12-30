import { trackTimedOutImport } from "../importTimeoutTracker";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
};

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** microtask を数回回して tracker 内の着地→onSettled 連鎖を流す */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
}

describe("trackTimedOutImport", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test("watchdog前に成功着地 → onSettled(ok) が1回・onWatchdog は呼ばれない・timer解放", async () => {
    const d = makeDeferred<string>();
    const onWatchdog = jest.fn();
    const onSettled = jest.fn();
    trackTimedOutImport(d.promise, 180_000, onWatchdog, onSettled);

    d.resolve("done");
    await flushMicrotasks();

    expect(onWatchdog).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith({ ok: true, results: "done" });

    // 着地済みなら watchdog timer は解放済み（リークしない）
    jest.advanceTimersByTime(300_000);
    expect(onWatchdog).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  test("watchdog前に失敗着地 → onSettled(fail) が1回・onWatchdog は呼ばれない", async () => {
    const d = makeDeferred<string>();
    const onWatchdog = jest.fn();
    const onSettled = jest.fn();
    trackTimedOutImport(d.promise, 180_000, onWatchdog, onSettled);

    d.reject(new Error("boom"));
    await flushMicrotasks();

    expect(onWatchdog).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
    const outcome = onSettled.mock.calls[0][0] as { ok: boolean; error: unknown };
    expect(outcome.ok).toBe(false);
    expect((outcome.error as Error).message).toBe("boom");
  });

  test("watchdog到達後に成功着地 → onWatchdog 1回・onSettled(ok) 1回", async () => {
    const d = makeDeferred<string>();
    const onWatchdog = jest.fn();
    const onSettled = jest.fn();
    trackTimedOutImport(d.promise, 180_000, onWatchdog, onSettled);

    await jest.advanceTimersByTimeAsync(180_000);
    expect(onWatchdog).toHaveBeenCalledTimes(1);

    d.resolve("late");
    await flushMicrotasks();

    expect(onWatchdog).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith({ ok: true, results: "late" });
  });

  test("watchdog到達後に失敗着地 → onWatchdog 1回・onSettled(fail) 1回", async () => {
    const d = makeDeferred<string>();
    const onWatchdog = jest.fn();
    const onSettled = jest.fn();
    trackTimedOutImport(d.promise, 180_000, onWatchdog, onSettled);

    await jest.advanceTimersByTimeAsync(180_000);
    expect(onWatchdog).toHaveBeenCalledTimes(1);

    d.reject(new Error("late-fail"));
    await flushMicrotasks();

    expect(onSettled).toHaveBeenCalledTimes(1);
    const outcome = onSettled.mock.calls[0][0] as { ok: boolean; error: unknown };
    expect(outcome.ok).toBe(false);
    expect((outcome.error as Error).message).toBe("late-fail");
  });

  test("onSettled が同期throwしてもunhandled rejectionにならない・trackerは継続", async () => {
    const d = makeDeferred<string>();
    const unhandled: unknown[] = [];
    const handler = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", handler);
    try {
      const onSettled = jest.fn(() => {
        throw new Error("ui-side effect failed");
      });
      trackTimedOutImport(d.promise, 180_000, jest.fn(), onSettled);

      d.resolve("done");
      await flushMicrotasks();

      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", handler);
    }
  });

  test("onSettled がasync rejectしてもunhandled rejectionにならない", async () => {
    const d = makeDeferred<string>();
    const unhandled: unknown[] = [];
    const handler = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", handler);
    try {
      const onSettled = jest.fn(async () => {
        throw new Error("async ui failure");
      });
      trackTimedOutImport(d.promise, 180_000, jest.fn(), onSettled);

      d.resolve("done");
      await flushMicrotasks();

      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", handler);
    }
  });

  test("onWatchdog が例外を投げても最終着地で onSettled が1回呼ばれる", async () => {
    const d = makeDeferred<string>();
    const onWatchdog = jest.fn(() => {
      throw new Error("watchdog dialog failed");
    });
    const onSettled = jest.fn();
    trackTimedOutImport(d.promise, 180_000, onWatchdog, onSettled);

    await jest.advanceTimersByTimeAsync(180_000);
    expect(onWatchdog).toHaveBeenCalledTimes(1);

    d.resolve("done");
    await flushMicrotasks();

    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith({ ok: true, results: "done" });
  });

  test("watchdog到達後も着地を待ち続ける（watchdogは打ち切りでない）", async () => {
    const d = makeDeferred<string>();
    const onWatchdog = jest.fn();
    const onSettled = jest.fn();
    trackTimedOutImport(d.promise, 180_000, onWatchdog, onSettled);

    await jest.advanceTimersByTimeAsync(180_000);
    expect(onWatchdog).toHaveBeenCalledTimes(1);
    expect(onSettled).not.toHaveBeenCalled();

    // watchdog後もさらに時間が経過してから着地する
    await jest.advanceTimersByTimeAsync(600_000);
    d.resolve("very-late");
    await flushMicrotasks();

    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith({ ok: true, results: "very-late" });
  });
});
