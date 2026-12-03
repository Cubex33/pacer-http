import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SystemClock } from "../../src/limiter/clock.js";
import { Pacer, pacer } from "../../src/pacer.js";
import type { WaitInfo } from "../../src/types.js";

const URL_A = "https://api.example.com/a";
const KEY = "https://api.example.com";

/** GitHub-style headers; reset is `resetInMs` from "now". */
function gh(limit: number, remaining: number, resetInMs: number): Record<string, string> {
  return {
    "x-ratelimit-limit": String(limit),
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-reset": String(Math.ceil((Date.now() + resetInMs) / 1000)),
  };
}

/** Drain the microtask queue without touching (possibly fake) timers. */
async function flushMicrotasks(times = 10): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("onWait", () => {
  it("reports a quota pause before it starts", async () => {
    const fn = async () => new Response("ok", { headers: gh(10, 0, 60_000) });
    const waits: WaitInfo[] = [];
    const fetch = pacer(fn, { jitter: "none", onWait: (w) => waits.push(w) });

    await fetch(URL_A); // observes an exhausted bucket
    const second = fetch(URL_A);
    await vi.advanceTimersByTimeAsync(61_000);
    await second;

    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ key: KEY, reason: "quota" });
    expect(waits[0]!.waitMs).toBeGreaterThanOrEqual(60_000);
    expect(waits[0]!.reset).toBeInstanceOf(Date);
  });

  it("reports a token pause when the token budget is spent", async () => {
    const headers = {
      "x-ratelimit-limit-tokens": "1000",
      "x-ratelimit-remaining-tokens": "0",
      "x-ratelimit-reset-tokens": "1m",
      "x-ratelimit-limit-requests": "100",
      "x-ratelimit-remaining-requests": "99",
      "x-ratelimit-reset-requests": "1s",
    };
    const fn = async () => new Response("ok", { headers });
    const waits: WaitInfo[] = [];
    const fetch = pacer(fn, { jitter: "none", tokenCost: 1_000, onWait: (w) => waits.push(w) });

    await fetch(URL_A); // observes an exhausted token budget
    const second = fetch(URL_A);
    await vi.advanceTimersByTimeAsync(61_000);
    await second;

    expect(waits.map((w) => w.reason)).toEqual(["tokens"]);
    expect(waits[0]!.reset).toBeInstanceOf(Date);
  });

  it("reports interval waits with their exact spacing", async () => {
    const waits: WaitInfo[] = [];
    const p = new Pacer({
      initial: { limit: 2, windowMs: 1_000 },
      jitter: "none",
      onWait: (w) => waits.push(w),
    });

    const jobs = [p.schedule(() => Promise.resolve(1)), p.schedule(() => Promise.resolve(2))];
    await vi.advanceTimersByTimeAsync(600);
    await Promise.all(jobs);

    expect(waits).toEqual([{ key: "default", reason: "interval", waitMs: 500, reset: null }]);
  });

  it("propagates hook exceptions to the caller", async () => {
    const fn = async () => new Response("ok", { headers: gh(10, 0, 60_000) });
    const fetch = pacer(fn, {
      jitter: "none",
      onWait: () => {
        throw new Error("hook boom");
      },
    });

    await fetch(URL_A);
    const second = fetch(URL_A);
    // Attach the rejection handler before the timer fires to avoid an
    // unhandled-rejection report.
    const assertion = expect(second).rejects.toThrow("hook boom");
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
  });
});

describe("robustness", () => {
  it("aborts a request whose signal is already aborted while queued for a slot", async () => {
    const p = new Pacer({ maxConcurrent: 1 });
    let release: (() => void) | undefined;
    const first = p.schedule(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await flushMicrotasks();
    expect(release).toBeTypeOf("function");

    const controller = new AbortController();
    controller.abort();
    const second = p.schedule(() => Promise.resolve("never"), { signal: controller.signal });

    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    release!();
    await first;
  });

  it("aborts a request that is queued when the signal fires", async () => {
    const p = new Pacer({ maxConcurrent: 1 });
    let release: (() => void) | undefined;
    const first = p.schedule(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await flushMicrotasks();

    const controller = new AbortController();
    const second = p.schedule(() => Promise.resolve("never"), { signal: controller.signal });
    await flushMicrotasks();
    controller.abort();

    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    release!();
    await first;
  });

  it("cancel() detaches the sleep's abort listener", () => {
    const clock = new SystemClock();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const handle = clock.sleep(60_000, { signal: controller.signal });
    handle.cancel();
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});

describe("option validation", () => {
  it("rejects configurations that would silently deadlock or misbehave", () => {
    expect(() => new Pacer({ maxConcurrent: 0 })).toThrow(/maxConcurrent/);
    expect(() => new Pacer({ maxConcurrent: -1 })).toThrow(RangeError);
    expect(() => new Pacer({ maxRetries: -1 })).toThrow(/maxRetries/);
    expect(() => new Pacer({ maxRetries: 1.5 })).toThrow(/maxRetries/);
    expect(() => new Pacer({ maxWaitMs: -1 })).toThrow(/maxWaitMs/);
    expect(() => new Pacer({ maxWaitMs: Number.NaN })).toThrow(/maxWaitMs/);
    expect(() => new Pacer({ initial: { limit: 0, windowMs: 1_000 } })).toThrow(/initial\.limit/);
    expect(() => new Pacer({ initial: { limit: 1, windowMs: 0 } })).toThrow(/initial\.windowMs/);
  });

  it("accepts Infinity for unbounded concurrency and wait caps", () => {
    expect(() => new Pacer({ maxConcurrent: Infinity, maxWaitMs: Infinity })).not.toThrow();
  });

  it("validates through the pacer() wrapper too", () => {
    expect(() => pacer(globalThis.fetch, { maxConcurrent: 0 })).toThrow(RangeError);
  });
});
