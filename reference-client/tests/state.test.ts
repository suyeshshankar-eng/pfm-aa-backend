import { describe, expect, test } from "bun:test";
import { memoryKeyStore, loadOrCreateDeviceKeys } from "../src/lib/keys";
import { memoryKV, type KV } from "../src/lib/storage";
import { createStore } from "../src/state/store";
import { initialState, reduce, type Action, type AppState } from "../src/state/app";
import { createController } from "../src/state/controller";
import { DEFAULTS } from "../src/state/config";
import { decide, recordFetch, emptyCadence, MONTHLY_CAP, BASE_GAP_MS, WEEKLY_GAP_MS } from "../src/state/cadence";
import { loadJob } from "../src/state/jobs";
import { sealJson, openJson } from "../src/state/vault";
import { CancelledError, TransportError, type Reply, type Transport } from "../src/transport/types";
import type { MockRecord } from "../src/mock/enclave";
import { keyHash16 } from "../src/mock/enclave";
import records from "../src/mock/fixtures/records-customer-test-001.json";

const ALL = records as MockRecord[];
const byDate = [...ALL].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

async function rig(o: { legacy?: boolean; mode?: "mock"; window?: MockRecord[]; kv?: KV; keys?: Awaited<ReturnType<typeof loadOrCreateDeviceKeys>>; clock?: { t: number }; wrap?: Parameters<typeof createController>[0]["wrapTransport"] } = {}) {
  const keys = o.keys ?? (await loadOrCreateDeviceKeys(memoryKeyStore()));
  const kv = o.kv ?? memoryKV();
  const store = createStore<AppState, Action>(reduce, initialState({ ...DEFAULTS, mode: "mock" }));
  const clock = o.clock ?? { t: Date.parse("2026-09-22T10:00:00Z") };
  const modelCalls: number[] = [];
  const c = createController({
    kv, keys, store, now: () => new Date(clock.t), mockLatencyMs: 0,
    mockProcess: { legacy: o.legacy, records: o.window ?? ALL, onModelCalls: (n) => modelCalls.push(n) },
    wrapTransport: o.wrap,
  });
  return { c, kv, keys, store, clock, modelCalls };
}
const DAY = 86_400_000;

describe("first refresh", () => {
  test("builds the ledger from a delta and derives the same totals the enclave's full document has", async () => {
    const r = await rig();
    await r.c.boot();
    expect(r.store.get().insights).toBeNull();
    await r.c.refresh();
    const s = r.store.get();
    expect(s.phase).toBe("idle");
    expect(s.ledgerTxns).toBe(91);
    expect(s.insights!.recordsIn).toBe(91);
    expect(s.insights!.totals.spend).toBeGreaterThan(0);
    expect(s.lastRun!.newTxns).toBe(91);
    expect(r.modelCalls[0]).toBeGreaterThan(0);
    expect(r.modelCalls[0]).toBeLessThan(91); // dedupe by narration key
  });
});

describe("least TEE work", () => {
  test("an unchanged window costs zero model calls and adds nothing", async () => {
    const r = await rig();
    await r.c.refresh();
    r.clock.t += DAY;
    await r.c.refresh();
    expect(r.modelCalls[1]).toBe(0);
    expect(r.store.get().lastRun).toMatchObject({ modelCalls: 0, newTxns: 0 });
    expect(r.store.get().ledgerTxns).toBe(91);
  });

  test("a growing window decides only keys the device has never seen", async () => {
    const early = byDate.slice(0, 60);
    const r1 = await rig({ window: early });
    await r1.c.refresh();
    const first = r1.modelCalls[0]!;
    // same device, same kv, later the AA window holds everything
    const r2 = await rig({ window: byDate, kv: r1.kv, keys: r1.keys, clock: { t: r1.clock.t + DAY } });
    await r2.c.boot();
    await r2.c.refresh();
    expect(r2.store.get().ledgerTxns).toBe(91);
    expect(r2.store.get().lastRun!.newTxns).toBe(31);
    const full = (await rig()); await full.c.refresh();
    expect(first + r2.modelCalls[0]!).toBe(full.modelCalls[0]!); // no key decided twice across jobs
  });

  test("the delta reply carries no rollups, behaviour, nudges or lists", async () => {
    let seen = "";
    const r = await rig({ wrap: (b) => ({ ...b, transport: { ...b.transport, send: async (j, e, h) => { const x = await b.transport.send(j, e, h); if (x.outcome === "ok") seen = x.output; return x; } } }) });
    await r.c.refresh();
    expect(JSON.parse(seen).meta).toMatchObject({ recordsIn: 91 });
    expect(Object.keys(JSON.parse(seen)).sort()).toEqual(["meta", "provenance", "schema", "sealed"]);
  });
});

describe("persistence", () => {
  test("opening the app renders the stored ledger with NO job", async () => {
    const r1 = await rig();
    await r1.c.refresh();
    let sends = 0;
    const r2 = await rig({ kv: r1.kv, keys: r1.keys, wrap: (b) => ({ ...b, transport: { ...b.transport, send: async (...a) => { sends++; return b.transport.send(...a); } } }) });
    await r2.c.boot();
    expect(r2.store.get().ledgerTxns).toBe(91);
    expect(r2.store.get().insights).not.toBeNull();
    expect(sends).toBe(0);
  });

  test("the ledger is never on disk in plaintext", async () => {
    const r = await rig();
    await r.c.refresh();
    const stored = await r.kv.get<string>("ledger");
    expect(stored!.split(".")).toHaveLength(5); // compact JWE
    expect(stored).not.toContain("NEFT");
    expect(JSON.stringify(await loadJob(r.kv))).not.toContain("NEFT");
  });

  test("the vault round-trips and refuses another device's key", async () => {
    const a = await loadOrCreateDeviceKeys(memoryKeyStore());
    const b = await loadOrCreateDeviceKeys(memoryKeyStore());
    const jwe = await sealJson({ x: 1 }, a);
    expect(await openJson(jwe, a)).toEqual({ x: 1 });
    await expect(openJson(jwe, b)).rejects.toThrow();
  });

  test("a reply that arrived but was never applied is applied on next launch, with no network", async () => {
    const r1 = await rig();
    const realSet = r1.kv.set.bind(r1.kv);
    let failOnce = true;
    r1.kv.set = async (k, v) => { if (k === "ledger" && failOnce) { failOnce = false; throw new Error("disk full"); } return realSet(k, v); };
    await r1.c.refresh();
    expect((await loadJob(r1.kv))!.status).toBe("replied"); // persisted before apply
    expect(r1.store.get().ledgerTxns).toBe(0);

    let sends = 0;
    const r2 = await rig({ kv: r1.kv, keys: r1.keys, wrap: (b) => ({ ...b, transport: { ...b.transport, send: async (...a) => { sends++; return b.transport.send(...a); } } }) });
    await r2.c.boot();
    expect(r2.store.get().ledgerTxns).toBe(91);
    expect((await loadJob(r1.kv))!.status).toBe("applied");
    expect(sends).toBe(0);
  });
});

describe("interrupted jobs", () => {
  /** Drops the connection after the job is sent; the "backend" keeps the reply for resume(). */
  function flaky(): NonNullable<Parameters<typeof createController>[0]["wrapTransport"]> {
    let held: Reply | undefined;
    return (b) => {
      const t: Transport = {
        name: "flaky",
        async send(job, e, h) { held = await b.transport.send(job, e); throw new TransportError("connection reset"); },
        async resume(_id, _e, h) { await h?.beforeAck?.((held as Extract<Reply, { outcome: "ok" }>).output); return held!; },
      };
      return { ...b, transport: t };
    };
  }

  test("a dropped connection leaves a pending job; resume re-attaches by jobId and never re-sends", async () => {
    let sent = 0;
    const base = flaky();
    const r = await rig({ wrap: (b) => { const w = base(b); const s = w.transport.send.bind(w.transport); return { ...w, transport: { ...w.transport, send: async (...a: Parameters<Transport["send"]>) => { sent++; return s(...a); } } }; } });
    await r.c.refresh();
    expect(r.store.get().phase).toBe("interrupted");
    const id = r.store.get().pendingJobId!;
    expect(id).toBeTruthy();
    await r.c.resume();
    expect(r.store.get().phase).toBe("idle");
    expect(r.store.get().pendingJobId).toBeNull();
    expect(r.store.get().ledgerTxns).toBe(91);
    expect(sent).toBe(1);
  });

  test("the mock cannot re-attach: the job is marked lost, not retried", async () => {
    const r = await rig({ wrap: (b) => ({ ...b, transport: { name: "x", send: async () => { throw new TransportError("reset"); } } }) });
    await r.c.refresh();
    expect(r.store.get().phase).toBe("interrupted");
    await r.c.resume();
    expect(r.store.get().phase).toBe("error");
    expect((await loadJob(r.kv))!.status).toBe("lost");
  });

  test("cancel stops the request and the job is not applied", async () => {
    const r = await rig({ wrap: (b) => ({ ...b, transport: { name: "slow", send: (_j, _e, h) => new Promise<Reply>((_ok, no) => h?.signal?.addEventListener("abort", () => no(new CancelledError()))) } }) });
    const p = r.c.refresh();
    await new Promise((x) => setTimeout(x, 20));
    expect(r.store.get().phase).toBe("working");
    r.c.cancel();
    await p;
    expect(r.store.get().phase).toBe("idle");
    expect((await loadJob(r.kv))!.status).toBe("cancelled");
    expect(r.store.get().ledgerTxns).toBe(0);
  });

  test("an enclave refusal is final, not resumable", async () => {
    const r = await rig({ wrap: (b) => ({ ...b, transport: { name: "x", send: async () => ({ outcome: "error", errorType: "ConsentRejectedError" }) as Reply } }) });
    await r.c.refresh();
    expect(r.store.get().phase).toBe("error");
    expect(r.store.get().status).toContain("ConsentRejectedError");
    expect(r.store.get().pendingJobId).toBeNull();
  });
});

describe("delta protocol", () => {
  test("the decision-cache key matches the kit's (shared vector with pfm-tee-kit tests/test_delta.py)", async () => {
    expect(await keyHash16("debit", "FT", "SYNTHETIC NEFT/SCHOOL FEES")).toBe("20028b3aa5bfe616");
    expect(await keyHash16("DEBIT", "ft", "synthetic neft/school fees")).toBe("20028b3aa5bfe616"); // case-insensitive on type/mode, normalised narration
  });

  test("decisions made under another taxonomy are re-decided, not reused", async () => {
    const r = await rig();
    await r.c.refresh();
    const sealed = await r.kv.get<string>("ledger");
    const l = await openJson<{ taxonomy: string }>(sealed!, r.keys);
    await r.kv.set("ledger", await sealJson({ ...l, taxonomy: "urn:sahamati:pfm-taxonomy:999" }, r.keys));
    const r2 = await rig({ kv: r.kv, keys: r.keys, clock: { t: r.clock.t + DAY } });
    await r2.c.boot();
    await r2.c.refresh();
    expect(r2.modelCalls[0]).toBeGreaterThan(0); // the unchanged-window refresh costs 0 when the taxonomy matches (see "least TEE work")
  });
});

describe("legacy enclave", () => {
  test("a full document in answer to a delta job is shown as-is and the ledger is left alone", async () => {
    const r = await rig({ legacy: true });
    await r.c.refresh();
    const s = r.store.get();
    expect(s.phase).toBe("idle");
    expect(s.status).toContain("does not support incremental mode");
    expect(s.legacy).not.toBeNull();
    expect(s.insights).toBeNull();
    expect(s.ledgerTxns).toBe(0);
    expect((await loadJob(r.kv))!.status).toBe("applied");
  });
});

describe("stale credentials", () => {
  test("a credential refusal drops the cache and retries once with fresh credentials", async () => {
    let sends = 0;
    const r = await rig({ wrap: (b) => ({ ...b, transport: { ...b.transport, send: async (j, e, h) => (++sends === 1 ? ({ outcome: "error", errorType: "PresentationInvalidError" } as Reply) : b.transport.send(j, e, h)) } }) });
    await r.kv.set(`creds:${DEFAULTS.relayUrl}`, { holder: "x", bundle: {} });
    await r.c.refresh();
    expect(sends).toBe(2);
    expect(r.store.get().ledgerTxns).toBe(91);
    expect(await r.kv.get(`creds:${DEFAULTS.relayUrl}`)).toBeUndefined();
  });

  test("it retries only once, and other refusals are never retried", async () => {
    let sends = 0;
    const r = await rig({ wrap: (b) => ({ ...b, transport: { ...b.transport, send: async () => { sends++; return { outcome: "error", errorType: "PresentationInvalidError" } as Reply; } } }) });
    await r.c.refresh();
    expect(sends).toBe(2);
    expect(r.store.get().phase).toBe("error");
    sends = 0;
    const r2 = await rig({ wrap: (b) => ({ ...b, transport: { ...b.transport, send: async () => { sends++; return { outcome: "error", errorType: "ConsentRejectedError" } as Reply; } } }) });
    await r2.c.refresh();
    expect(sends).toBe(1);
  });
});

describe("tamper", () => {
  test("changing `known` after signing is refused: the presentation digest covers the delta block", async () => {
    const r = await rig({ wrap: (b) => ({ ...b, transport: { ...b.transport, send: async (j, e, h) => b.transport.send({ ...j, body: { ...j.body, delta: { known: { aaaaaaaaaaaaaaaa: ["salary", 1] } } } }, e, h) } }) });
    await r.c.refresh();
    expect(r.store.get().status).toContain("PayloadDigestMismatchError");
  });
});

describe("cadence", () => {
  const t0 = new Date("2026-09-10T10:00:00Z");
  test("a fresh ledger is due and allowed", () => {
    const d = decide(emptyCadence(), t0);
    expect(d).toMatchObject({ manualAllowed: true, due: true, fetchesLeft: MONTHLY_CAP });
  });
  test("debounces manual refresh, then due after the base gap", () => {
    const c = recordFetch(emptyCadence(), t0, 5);
    expect(decide(c, new Date(t0.getTime() + 60_000)).manualAllowed).toBe(false);
    expect(decide(c, new Date(t0.getTime() + 3_600_000))).toMatchObject({ manualAllowed: true, due: false });
    expect(decide(c, new Date(t0.getTime() + BASE_GAP_MS + 1)).due).toBe(true);
  });
  test("two empty increments back off to weekly", () => {
    let c = recordFetch(emptyCadence(), t0, 5);
    c = recordFetch(c, new Date(t0.getTime() + DAY), 0);
    c = recordFetch(c, new Date(t0.getTime() + 2 * DAY), 0);
    const last = new Date(t0.getTime() + 2 * DAY);
    expect(decide(c, new Date(last.getTime() + BASE_GAP_MS + 1)).due).toBe(false);
    expect(decide(c, new Date(last.getTime() + WEEKLY_GAP_MS + 1)).due).toBe(true);
  });
  test("a new month resets the budget; the cap blocks manual refresh", () => {
    let c = emptyCadence();
    for (let i = 0; i < MONTHLY_CAP; i++) c = recordFetch(c, new Date(t0.getTime() + i * 60_000), 1);
    expect(decide(c, new Date(t0.getTime() + 3_600_000)).manualAllowed).toBe(false);
    expect(decide(c, new Date("2026-10-02T10:00:00Z")).manualAllowed).toBe(true);
  });
  test("the controller refuses a refresh with no budget and says why", async () => {
    const r = await rig();
    await r.c.refresh();
    await r.c.refresh(); // same minute: debounced
    expect(r.store.get().status).toContain("moment ago");
    expect(r.modelCalls).toHaveLength(1);
  });
});

describe("store", () => {
  test("reducer is pure, subscribers fire once per change, log is bounded", () => {
    const s = createStore<AppState, Action>(reduce, initialState());
    let n = 0;
    s.subscribe(() => n++);
    s.dispatch({ t: "phase", phase: "working" });
    s.dispatch({ t: "phase", phase: "working" }); // new object each time → counts
    for (let i = 0; i < 300; i++) s.dispatch({ t: "log", line: String(i) });
    expect(s.get().log).toHaveLength(200);
    expect(n).toBeGreaterThan(2);
  });
});
