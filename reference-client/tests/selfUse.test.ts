import { afterEach, describe, expect, test } from "bun:test";
import { memoryKeyStore, loadOrCreateDeviceKeys } from "../src/lib/keys";
import { memoryKV } from "../src/lib/storage";
import { createStore } from "../src/state/store";
import { initialState, reduce, type Action, type AppState } from "../src/state/app";
import { createController } from "../src/state/controller";
import { DEFAULTS } from "../src/state/config";
import { SELF_USE_DATA_LIFE_MS, type SelfUseRecord } from "../src/state/selfUse";
import { classifyRecord, CLASSIFIER } from "../src/analysis/classify";
import records from "../src/mock/fixtures/records-customer-test-001.json";
import golden from "../src/mock/fixtures/insights-customer-test-001.json";

const ALL = records as SelfUseRecord[];
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

async function rig(source?: () => Promise<SelfUseRecord[]>) {
  const keys = await loadOrCreateDeviceKeys(memoryKeyStore());
  const kv = memoryKV();
  const store = createStore<AppState, Action>(reduce, initialState({ ...DEFAULTS, mode: "device" }));
  const clock = { t: Date.parse("2026-09-22T10:00:00Z") };
  const make = () => createController({ kv, keys, store, now: () => new Date(clock.t), selfUseSource: source });
  return { c: make(), make, kv, store, clock };
}

describe("on-device classifier == kit rules-local (golden, 91 synthetic records)", () => {
  test("the golden was produced by the same decider", () => expect(golden.decider).toEqual({ ...CLASSIFIER }));
  test("every label matches: category, p, essential", () => {
    const by = new Map(golden.labels.map((l) => [l.txnId, l]));
    for (const r of ALL) {
      const g = by.get(r.txnId)!;
      expect([r.txnId, classifyRecord(r)]).toEqual([r.txnId, { category: g.category, p: g.p, essential: g.essential }]);
    }
  });
  test("a miss is unclassified at p = 0.5, never essential", () => {
    expect(classifyRecord({ type: "debit", mode: "UPI", narration: "SYNTHETIC QQQ 123", amount: -10 })).toEqual({ category: "unclassified", p: 0.5, essential: false });
  });
  test("the rail counts, as in the kit's state string", () => {
    expect(classifyRecord({ type: "debit", mode: "ATM", narration: "SYNTHETIC WDL", amount: -2000 }).category).toBe("cash");
  });
});

describe("device mode", () => {
  test("a refresh derives the kit's totals with no network call", async () => {
    let calls = 0;
    globalThis.fetch = (() => { calls++; throw new Error("network used in device mode"); }) as unknown as typeof fetch;
    const r = await rig();
    await r.c.boot();
    await r.c.refresh();
    const s = r.store.get();
    expect(s.phase).toBe("idle");
    expect(calls).toBe(0);
    expect(s.ledgerTxns).toBe(91);
    expect(JSON.parse(JSON.stringify(s.insights!.totals))).toEqual(golden.totals);
    expect(JSON.parse(JSON.stringify(s.insights!.outflowsByCategory))).toEqual(golden.outflowsByCategory);
    expect(s.lastRun).toMatchObject({ modelCalls: 0, newTxns: 91 });
    expect(await r.kv.get("job")).toBeUndefined(); // no job was ever created
  });

  test("the ledger on disk is sealed, not plaintext", async () => {
    const r = await rig();
    await r.c.boot();
    await r.c.refresh();
    const raw = await r.kv.get<string>("ledger");
    expect(typeof raw).toBe("string");
    expect(raw!.split(".")).toHaveLength(5);
    expect(raw).not.toContain("SCHOOL");
  });

  test("transactions are deleted once the 7-day data life has passed; the fetch count is kept", async () => {
    const r = await rig();
    await r.c.boot();
    await r.c.refresh();
    r.clock.t += SELF_USE_DATA_LIFE_MS - 60_000;
    const c2 = r.make();
    await c2.boot();
    expect(c2.getLedger().txns.length).toBe(91); // still inside the data life
    r.clock.t += 60_000;
    const c3 = r.make();
    await c3.boot();
    expect(c3.getLedger().txns.length).toBe(0);
    expect(c3.getLedger().cadence.fetches).toBe(1);
    expect(r.store.get().insights).toBeNull();
    expect(r.store.get().status).toContain("7-day");
  });

  test("records not marked synthetic are refused and nothing is stored", async () => {
    const r = await rig(async () => [ALL[0]!, { ...ALL[1]!, narration: "UPI/PAYEE" }]);
    await r.c.boot();
    await r.c.refresh();
    expect(r.store.get().phase).toBe("error");
    expect(r.store.get().status).toContain("synthetic");
    expect(await r.kv.get("ledger")).toBeUndefined();
  });
});
