export const EVENT_COUNT_CONCURRENCY = 4;
export const EVENT_COUNT_TIMEOUT_MS = 5_000;

export interface SdkThreadEventsLike {
  list(args: {
    threadId: string;
    order?: "asc" | "desc";
    limit?: string;
    signal?: AbortSignal;
  }): Promise<Array<{ seq: number }>>;
}

export interface SdkThreadEventReaderOptions {
  concurrency?: number;
  timeoutMs?: number;
}

export interface ThreadEventReader {
  getEventCount(threadId: string, options?: { bypassCache?: boolean }): Promise<number>;
  getEventCounts(threadIds: string[], options?: { skipNotFound?: boolean }): Promise<Map<string, number>>;
  clearCache?(): void;
  close?(): void;
}

/**
 * Recognises only structural "thread not found" SDK errors (never parses error
 * message text). Timeouts, aborts and other failures always return `false`.
 */
export function isThreadNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as Record<string, unknown>;
  if (record.code === "not_found" || record.code === "thread_not_found") {
    return true;
  }
  if (record.status === 404 || record.statusCode === 404) {
    return true;
  }
  return false;
}

export class SdkThreadEventReader implements ThreadEventReader {
  private sdkThreads: { events?: SdkThreadEventsLike };
  private concurrency: number;
  private timeoutMs: number;
  private cache = new Map<string, number>();

  constructor(
    sdkThreads: { events?: SdkThreadEventsLike },
    options?: SdkThreadEventReaderOptions,
  ) {
    this.sdkThreads = sdkThreads;
    this.concurrency =
      typeof options?.concurrency === "number" &&
      Number.isFinite(options.concurrency) &&
      options.concurrency >= 1
        ? Math.floor(options.concurrency)
        : EVENT_COUNT_CONCURRENCY;
    this.timeoutMs =
      typeof options?.timeoutMs === "number" &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : EVENT_COUNT_TIMEOUT_MS;
  }

  private requireEventsApi(): SdkThreadEventsLike {
    const events = this.sdkThreads?.events;
    if (!events || typeof events.list !== "function") {
      throw new Error("threads.events.list is unavailable");
    }
    return events;
  }

  private async fetchEventCount(threadId: string): Promise<number> {
    const events = this.requireEventsApi();
    const signal = AbortSignal.timeout(this.timeoutMs);

    let onAbort: (() => void) | undefined;
    let keepAliveTimer: ReturnType<typeof setTimeout> | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new Error("threads.events.list timed out"));
        return;
      }
      onAbort = () => reject(signal.reason ?? new Error("threads.events.list timed out"));
      signal.addEventListener("abort", onAbort, { once: true });
      // `AbortSignal.timeout()` uses an unref'd timer in Node.js; keep a ref'd
      // fallback timer for the duration of the in-flight call (cleared in
      // `finally`) so the timeout always fires even when no other I/O handle is active.
      keepAliveTimer = setTimeout(() => {
        reject(
          signal.aborted && signal.reason
            ? signal.reason
            : new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        );
      }, this.timeoutMs + 15);
    });

    let rows: unknown;
    try {
      rows = await Promise.race([
        Promise.resolve().then(() =>
          events.list({
            threadId,
            order: "desc",
            limit: "1",
            signal,
          }),
        ),
        abortPromise,
      ]);
    } finally {
      if (keepAliveTimer !== undefined) {
        clearTimeout(keepAliveTimer);
      }
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }

    if (!Array.isArray(rows)) {
      throw new Error("Invalid threads.events.list response");
    }
    if (rows.length === 0) {
      return 0;
    }

    const first = rows[0] as Record<string, unknown> | null | undefined;
    const seq = first && typeof first === "object" ? first.seq : undefined;
    if (typeof seq !== "number" || !Number.isFinite(seq) || seq < 0) {
      throw new Error(`Invalid threads.events.list seq for ${threadId}: ${String(seq)}`);
    }
    return seq;
  }

  public async getEventCount(threadId: string, options?: { bypassCache?: boolean }): Promise<number> {
    this.requireEventsApi();
    if (!options?.bypassCache && this.cache.has(threadId)) {
      return this.cache.get(threadId)!;
    }
    const count = await this.fetchEventCount(threadId);
    this.cache.set(threadId, count);
    return count;
  }

  public async getEventCounts(
    threadIds: string[],
    options?: { skipNotFound?: boolean },
  ): Promise<Map<string, number>> {
    this.requireEventsApi();

    const result = new Map<string, number>();
    const pending: string[] = [];
    const seen = new Set<string>();

    for (const id of threadIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (this.cache.has(id)) {
        result.set(id, this.cache.get(id)!);
      } else {
        pending.push(id);
      }
    }

    if (pending.length === 0) {
      return result;
    }

    const skipNotFound = options?.skipNotFound === true;
    let nextIndex = 0;
    let failed = false;
    let rejectEarly!: (err: unknown) => void;
    const earlyFailure = new Promise<never>((_, reject) => {
      rejectEarly = reject;
    });

    const workerCount = Math.min(this.concurrency, pending.length);
    const worker = async (): Promise<void> => {
      while (!failed) {
        const idx = nextIndex++;
        if (idx >= pending.length) return;
        const id = pending[idx];
        try {
          const count = await this.fetchEventCount(id);
          if (failed) return;
          this.cache.set(id, count);
          result.set(id, count);
        } catch (err) {
          if (skipNotFound && isThreadNotFoundError(err)) {
            continue;
          }
          if (!failed) {
            failed = true;
            rejectEarly(err);
          }
          return;
        }
      }
    };

    const workersDone = Promise.all(Array.from({ length: workerCount }, () => worker()));
    await Promise.race([workersDone, earlyFailure]);
    return result;
  }

  public clearCache(): void {
    this.cache.clear();
  }

  public close(): void {
    this.cache.clear();
  }
}

export class MockThreadEventReader implements ThreadEventReader {
  private counts: Map<string, number>;
  public shouldFail = false;
  public failForIds = new Map<string, unknown>();
  public queryLog: string[] = [];

  constructor(counts: Record<string, number> = {}) {
    this.counts = new Map(Object.entries(counts));
  }

  public async getEventCount(threadId: string, _options?: { bypassCache?: boolean }): Promise<number> {
    this.queryLog.push(threadId);
    if (this.shouldFail) {
      throw new Error("Mock event count query failed (fail-closed test)");
    }
    if (this.failForIds.has(threadId)) {
      throw this.failForIds.get(threadId);
    }
    return this.counts.get(threadId) ?? 0;
  }

  public async getEventCounts(
    threadIds: string[],
    options?: { skipNotFound?: boolean },
  ): Promise<Map<string, number>> {
    if (this.shouldFail) {
      throw new Error("Mock event count query failed (fail-closed test)");
    }
    const result = new Map<string, number>();
    for (const id of threadIds) {
      try {
        result.set(id, await this.getEventCount(id));
      } catch (err) {
        if (options?.skipNotFound && isThreadNotFoundError(err)) {
          continue;
        }
        throw err;
      }
    }
    return result;
  }

  public setEventCount(threadId: string, count: number): void {
    this.counts.set(threadId, count);
  }

  public clearCache(): void {
    // mock cache clear
  }
}
