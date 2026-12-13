/**
 * Порог `STREAM_MAX_BLOB_BYTES` = 4 МБ и адаптивный троттлинг нефинального
 * декода в потоковом `MediaRecorder` (PLUG-536, V6–V7, спека §8.0).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MicCapture,
  STREAM_DECODE_HIGH_INTERVAL_MS,
  STREAM_DECODE_MID_INTERVAL_MS,
  STREAM_DECODE_THROTTLE_HIGH_BYTES,
  STREAM_DECODE_THROTTLE_MID_BYTES,
  STREAM_MAX_BLOB_BYTES,
  streamDecodeMinIntervalMs,
  type CaptureEvent,
} from "../src/ui/capture.js";

class MockMediaRecorder {
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  state = "recording";
  mimeType = "audio/mp4";
  startTimeslice: number | undefined;
  requestDataCalls = 0;
  stopCalls = 0;
  onRequestData: ((mr: MockMediaRecorder) => void) | null = null;
  onStopHook: ((mr: MockMediaRecorder) => void) | null = null;

  constructor(
    public readonly stream: MediaStream,
    opts?: { mimeType?: string },
  ) {
    if (opts?.mimeType) this.mimeType = opts.mimeType;
  }

  static isTypeSupported(mime: string): boolean {
    return mime === "audio/mp4";
  }

  start(timeslice?: number): void {
    this.startTimeslice = timeslice;
    this.state = "recording";
  }

  requestData(): void {
    this.requestDataCalls += 1;
    this.onRequestData?.(this);
  }

  stop(): void {
    this.stopCalls += 1;
    this.state = "inactive";
    this.onStopHook?.(this);
  }

  emitChunk(bytes: number, fill = 1): void {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes).fill(fill)]) });
  }
}

function makeFakeStream(): MediaStream {
  const track = {
    readyState: "live",
    label: "Test Mic",
    onended: null,
    onmute: null,
    onunmute: null,
    stop() {
      this.readyState = "ended";
    },
    getSettings: () => ({ deviceId: "mic-1", sampleRate: 48_000 }),
  };
  return {
    active: true,
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
}

function setupRecorderHarness(opts: {
  decodeAudioData?: (buf: ArrayBuffer) => Promise<AudioBuffer>;
} = {}) {
  const decodeCalls: Array<{ at: number; bytes: number }> = [];
  const events: CaptureEvent[] = [];
  const createdRecorders: MockMediaRecorder[] = [];
  let sampleCounter = 0;

  class MockOfflineAudioContext {
    async decodeAudioData(buf: ArrayBuffer): Promise<AudioBuffer> {
      decodeCalls.push({ at: performance.now(), bytes: buf.byteLength });
      if (opts.decodeAudioData) return await opts.decodeAudioData(buf);
      // Всегда растёт пропорционально размеру буфера (+ минимум +1000 сэмплов).
      sampleCounter = Math.max(sampleCounter + 1000, Math.floor(buf.byteLength / 10));
      const n = sampleCounter;
      return { getChannelData: () => new Float32Array(n) } as unknown as AudioBuffer;
    }
  }

  class TrackingMediaRecorder extends MockMediaRecorder {
    constructor(stream: MediaStream, mrOpts?: { mimeType?: string }) {
      super(stream, mrOpts);
      createdRecorders.push(this);
    }
  }

  vi.stubGlobal("window", { MediaRecorder: TrackingMediaRecorder });
  vi.stubGlobal("MediaRecorder", TrackingMediaRecorder);
  vi.stubGlobal("OfflineAudioContext", MockOfflineAudioContext);

  const cap = new MicCapture();
  const c = cap as unknown as Record<string, unknown>;
  c.stream = makeFakeStream();
  c.onEvent = (ev: CaptureEvent) => events.push(ev);
  c.onChunk = () => {};
  (c.startRecorder as (info: string) => void).call(cap, "test");

  return {
    cap,
    c,
    mr: createdRecorders[0]!,
    createdRecorders,
    decodeCalls,
    events,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("capture 4 MB limit and adaptive decode throttle (V6–V7, §8.0)", () => {
  it("V6: STREAM_MAX_BLOB_BYTES is 4 MB; 600 KB..3 MB stay streaming, > 4 MB switches to fallback without losing chunks", async () => {
    vi.useFakeTimers();
    expect(STREAM_MAX_BLOB_BYTES).toBe(4 * 1024 * 1024);

    const { cap, mr, events } = setupRecorderHarness();
    mr.onStopHook = (r) => r.onstop?.();

    // 600 КБ — остаётся в потоковом режиме.
    mr.emitChunk(600 * 1024, 1);
    await vi.advanceTimersByTimeAsync(10);
    expect(cap.isStreaming()).toBe(true);
    expect(events.some((e) => e.kind === "fallback")).toBe(false);

    // 1.5 МБ (итого 1.5 МБ) — остаётся в потоковом режиме.
    mr.emitChunk(900 * 1024, 2);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(cap.isStreaming()).toBe(true);
    expect(events.some((e) => e.kind === "fallback")).toBe(false);

    // 3 МБ (итого 3 МБ) — остаётся в потоковом режиме.
    mr.emitChunk(1536 * 1024, 3);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(cap.isStreaming()).toBe(true);
    expect(events.some((e) => e.kind === "fallback")).toBe(false);

    // Превышаем 4 МБ (итого 4 МБ + 100 КБ) — чистый переход в fallback.
    mr.emitChunk(1160 * 1024, 4);
    expect(cap.isStreaming()).toBe(false);
    expect(events.some((e) => e.kind === "fallback")).toBe(true);

    // Все куски сохранены в owned и выходят целиком из finishRecording().
    const rec = await cap.finishRecording();
    expect(rec).not.toBeNull();
    expect(rec!.bytes.byteLength).toBe((600 + 900 + 1536 + 1160) * 1024);
  });

  it("V7: streamDecodeMinIntervalMs boundary values", () => {
    expect(streamDecodeMinIntervalMs(0)).toBe(0);
    expect(streamDecodeMinIntervalMs(STREAM_DECODE_THROTTLE_MID_BYTES - 1)).toBe(0);
    expect(streamDecodeMinIntervalMs(STREAM_DECODE_THROTTLE_MID_BYTES)).toBe(STREAM_DECODE_MID_INTERVAL_MS);
    expect(streamDecodeMinIntervalMs(STREAM_DECODE_THROTTLE_HIGH_BYTES)).toBe(STREAM_DECODE_MID_INTERVAL_MS);
    expect(streamDecodeMinIntervalMs(STREAM_DECODE_THROTTLE_HIGH_BYTES + 1)).toBe(STREAM_DECODE_HIGH_INTERVAL_MS);
    expect(STREAM_DECODE_MID_INTERVAL_MS).toBe(1_000);
    expect(STREAM_DECODE_HIGH_INTERVAL_MS).toBe(2_000);
  });

  it("V7: enforces 400ms / 1000ms / 2000ms intervals across size zones and decodes deferred chunks", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    // performance.now() может стартовать с 0 — первый декод НЕ должен троттлиться.
    const { mr, decodeCalls } = setupRecorderHarness();

    // Зона < 512 КБ: каждый кусок 400 мс стартует декод сразу.
    mr.emitChunk(100 * 1024);
    await vi.advanceTimersByTimeAsync(0);
    expect(decodeCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(400);
    mr.emitChunk(100 * 1024); // итого 200 КБ
    await vi.advanceTimersByTimeAsync(0);
    expect(decodeCalls).toHaveLength(2);
    expect(decodeCalls[1]!.at - decodeCalls[0]!.at).toBe(400);

    // Переход в зону 512..1536 КБ: 200 КБ + 400 КБ = 600 КБ.
    await vi.advanceTimersByTimeAsync(400); // t = +400 мс с прошлого старта → wait = 600 мс
    mr.emitChunk(400 * 1024);
    await vi.advanceTimersByTimeAsync(0);
    expect(decodeCalls).toHaveLength(2); // троттлится

    // Ещё кусок внутри окна (t = +800 мс → 700 КБ) — не запускает раньше 1000 мс.
    await vi.advanceTimersByTimeAsync(400);
    mr.emitChunk(100 * 1024);
    await vi.advanceTimersByTimeAsync(0);
    expect(decodeCalls).toHaveLength(2);

    // Через 200 мс (итого 1000 мс с прошлого старта) отложенный таймер декодирует оба куска (700 КБ).
    await vi.advanceTimersByTimeAsync(200);
    expect(decodeCalls).toHaveLength(3);
    expect(decodeCalls[2]!.at - decodeCalls[1]!.at).toBe(1_000);
    expect(decodeCalls[2]!.bytes).toBe(700 * 1024);

    // Переход в зону > 1536 КБ: 700 КБ + 900 КБ = 1600 КБ.
    await vi.advanceTimersByTimeAsync(400);
    mr.emitChunk(900 * 1024);
    await vi.advanceTimersByTimeAsync(1_200); // итого 1600 мс < 2000 мс
    mr.emitChunk(100 * 1024); // итого 1700 КБ
    expect(decodeCalls).toHaveLength(3);

    // Ещё 400 мс (итого 2000 мс) — отложенный таймер декодирует все 1700 КБ.
    await vi.advanceTimersByTimeAsync(400);
    expect(decodeCalls).toHaveLength(4);
    expect(decodeCalls[3]!.at - decodeCalls[2]!.at).toBe(2_000);
    expect(decodeCalls[3]!.bytes).toBe(1700 * 1024);
  });

  it("V7 (flush invariant): flushStream clears throttle timer before requestData, suppresses re-arming during flush, and immediately runs decodeOnce(true)", async () => {
    vi.useFakeTimers();
    const { cap, c, mr, decodeCalls } = setupRecorderHarness();

    // Первый декод сразу (600 КБ), следующий через 400 мс попадает в окно троттлинга (1000 мс).
    mr.emitChunk(600 * 1024);
    await vi.advanceTimersByTimeAsync(0);
    expect(decodeCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(400);
    mr.emitChunk(100 * 1024); // итого 700 КБ → взведён decodeThrottleTimer на 600 мс
    expect(c.decodeThrottleTimer).not.toBeNull();
    expect(decodeCalls).toHaveLength(1);

    // Проверяем инвариант: в момент mr.requestData() таймер уже очищен и streamFlushing === true.
    let timerAtRequestData: unknown = "unset";
    let flushingAtRequestData: unknown = "unset";
    mr.onRequestData = (r) => {
      timerAtRequestData = c.decodeThrottleTimer;
      flushingAtRequestData = c.streamFlushing;
      // Отдаём финальный кусок с задержкой 50 мс.
      setTimeout(() => {
        r.emitChunk(50 * 1024);
      }, 50);
    };

    const flushP = cap.flushStream();
    expect(timerAtRequestData).toBeNull();
    expect(flushingAtRequestData).toBe(true);

    // Прокручиваем 50 мс: хвост пришёл, decodeOnce(true) запускается НЕМЕДЛЕННО без ожидания 600 мс!
    await vi.advanceTimersByTimeAsync(50);
    await flushP;

    expect(c.streamFlushing).toBe(false);
    expect(c.decodeThrottleTimer).toBeNull();
    expect(decodeCalls).toHaveLength(2);
    expect(decodeCalls[1]!.bytes).toBe(750 * 1024);
    expect(cap.hasUndecodedTail()).toBe(false);

    // Прокручиваем остаток прежнего окна троттлинга — никаких лишних декодов.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(decodeCalls).toHaveLength(2);
  });

  it("V7 (flush invariant with decodeBusy/decodeDirty): no non-final decode or throttle timer re-arms during flushStream", async () => {
    vi.useFakeTimers();
    let releaseFirst!: () => void;
    let callIdx = 0;
    const { cap, c, mr, decodeCalls } = setupRecorderHarness({
      decodeAudioData: async (buf: ArrayBuffer) => {
        callIdx += 1;
        if (callIdx === 1) {
          await new Promise<void>((res) => {
            releaseFirst = res;
          });
        }
        return { getChannelData: () => new Float32Array(Math.floor(buf.byteLength / 10)) } as unknown as AudioBuffer;
      },
    });

    // 1. Запускаем первый нефинальный декод (держится в decodeBusy).
    mr.emitChunk(600 * 1024);
    await vi.advanceTimersByTimeAsync(0);
    expect(decodeCalls).toHaveLength(1);

    // 2. Пока decodeBusy активен, приходит второй кусок → decodeDirty = true.
    mr.emitChunk(100 * 1024);
    expect(c.decodeDirty).toBe(true);

    // 3. Запускаем flushStream() — requestData отдаёт хвост сразу, затем ждём decodeBusy.
    mr.onRequestData = (r) => {
      r.emitChunk(50 * 1024);
    };
    const flushP = cap.flushStream();
    await vi.advanceTimersByTimeAsync(0);

    // Во время активного flushStream приходит паразитный dataavailable — не должен взводить таймер!
    mr.emitChunk(10 * 1024);
    expect(c.decodeThrottleTimer).toBeNull();

    // Отпускаем первый декод — .finally() не запускает нефинальный декод и не взводит таймер.
    releaseFirst();
    await flushP;

    expect(decodeCalls).toHaveLength(2); // только первый нефинальный + финальный decodeOnce(true)
    expect(c.decodeThrottleTimer).toBeNull();
    expect(c.streamFlushing).toBe(false);
    expect(cap.hasUndecodedTail()).toBe(false);
  });

  it("V7 (cleanup): stop(), discardRecorder() via park(), startRecorder(), and stale mr callback never trigger decode", async () => {
    vi.useFakeTimers();

    // 1. stop() очищает таймер.
    const h1 = setupRecorderHarness();
    h1.mr.emitChunk(600 * 1024);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(400);
    h1.mr.emitChunk(100 * 1024);
    expect(h1.c.decodeThrottleTimer).not.toBeNull();
    h1.cap.stop();
    expect(h1.c.decodeThrottleTimer).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h1.decodeCalls).toHaveLength(1);

    // 2. park() (через discardRecorder) очищает таймер.
    const h2 = setupRecorderHarness();
    h2.mr.emitChunk(600 * 1024);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(400);
    h2.mr.emitChunk(100 * 1024);
    expect(h2.c.decodeThrottleTimer).not.toBeNull();
    h2.cap.park(30_000);
    expect(h2.c.decodeThrottleTimer).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h2.decodeCalls).toHaveLength(1);

    // 3. Тёплый park() → startRecorder("warm stream"): поколение то же, но колбэк таймера прежнего mr не запускает декод.
    const capturedCallbacks: Array<() => void> = [];
    const origSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: unknown, delay?: number) => {
      if (typeof fn === "function" && delay === 600) {
        capturedCallbacks.push(fn as () => void);
      }
      return origSetTimeout(fn as () => void, delay);
    }) as typeof setTimeout);

    const h3 = setupRecorderHarness();
    h3.mr.emitChunk(600 * 1024);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(400);
    h3.mr.emitChunk(100 * 1024); // взведён таймер на 600 мс для старого mr
    setTimeoutSpy.mockRestore();
    expect(capturedCallbacks).toHaveLength(1);

    const genBefore = h3.c.generation;
    h3.cap.park(30_000);
    await h3.cap.start(() => {}, () => {});
    expect(h3.c.generation).toBe(genBefore); // тёплый старт не меняет generation
    expect(h3.createdRecorders).toHaveLength(2); // создан новый mr

    // Даже если принудительно дёрнуть сохранённый колбэк таймера старого mr — `this.mr !== mr` блокирует декод.
    capturedCallbacks[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(h3.decodeCalls).toHaveLength(1);

    h3.cap.stop();
  });
});
