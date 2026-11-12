export interface Runner {
  /** Asks for a call; calls merge and never overlap. */
  request(): void;
  /** Cancels the trailing call and ignores any result still in flight. */
  dispose(): void;
}

/**
 * One call in flight at most. Requests made meanwhile merge into one trailing call, and calls start at least
 * `gapMs` apart (start to start). A rejection is dropped without `apply`; the next request runs normally.
 */
export function createRunner<T>(run: () => Promise<T>, apply: (value: T) => void, opts: { gapMs: number }): Runner {
  let inFlight = false;
  let pending = false;
  let disposed = false;
  let lastStart = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function schedule(): void {
    if (disposed || inFlight || timer !== null) return;
    const wait = Math.max(0, lastStart + opts.gapMs - Date.now());
    if (wait === 0) start();
    else timer = setTimeout(start, wait);
  }

  function start(): void {
    timer = null;
    if (disposed) return;
    inFlight = true;
    lastStart = Date.now();
    let call: Promise<T>;
    try {
      call = run();
    } catch (error) {
      call = Promise.reject(error);
    }
    call.then(
      (value) => {
        if (!disposed) apply(value);
      },
      () => {},
    ).finally(() => {
      inFlight = false;
      if (pending && !disposed) {
        pending = false;
        schedule();
      }
    });
  }

  return {
    request() {
      if (disposed) return;
      if (inFlight) pending = true;
      else schedule();
    },
    dispose() {
      disposed = true;
      pending = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

export interface RunnerSet<T> {
  /** Starts a runner for the id; a no-op when it already has one or the set was disposed. */
  track(id: string): void;
  /** Requests a call; a no-op for an id that is not tracked, so a delayed callback cannot recreate a runner. */
  request(id: string): void;
  drop(id: string): void;
  dispose(): void;
}

/** A runner per id, always reached through the currently tracked entry. */
export function createRunnerSet<T>(opts: { run: (id: string) => Promise<T>; apply: (id: string, value: T) => void; gapMs: number }): RunnerSet<T> {
  const runners = new Map<string, Runner>();
  let closed = false;
  return {
    track(id) {
      if (closed || runners.has(id)) return;
      runners.set(id, createRunner(() => opts.run(id), (value) => opts.apply(id, value), { gapMs: opts.gapMs }));
    },
    request(id) {
      runners.get(id)?.request();
    },
    drop(id) {
      runners.get(id)?.dispose();
      runners.delete(id);
    },
    dispose() {
      closed = true;
      for (const runner of runners.values()) runner.dispose();
      runners.clear();
    },
  };
}
