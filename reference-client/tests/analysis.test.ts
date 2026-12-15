import { describe, expect, test } from "bun:test";
import records from "./fixtures/records-customer-test-001.json";
import golden from "../src/mock/fixtures/insights-customer-test-001.json";
import { deriveInsights, keyHash, normaliseNarration, recordKey } from "../src/analysis/derive";
import { mean, median, pyRound } from "../src/analysis/num";
import type { LedgerTxn } from "../src/analysis/types";

/** Build the ledger the way the device will: raw rows + the enclave's labels (here, the golden's). */
function ledger(): LedgerTxn[] {
  const by = new Map(golden.labels.map((l) => [l.txnId, l]));
  return (records as Array<Record<string, any>>).map((r) => {
    const l = by.get(r.txnId)!;
    return {
      txnId: r.txnId, date: r.date, amount: r.amount, type: r.type, mode: r.mode, narration: normaliseNarration(r.narration),
      accountLabel: r.accountLabel, category: l.category, p: l.p, essential: l.essential, balance: r.balance, timestamp: r.timestamp,
    };
  });
}

// JSON round trip drops undefined and turns -0 into 0, exactly as the golden file is read.
const norm = <T>(x: T): T => JSON.parse(JSON.stringify(x));

describe("python parity numerics", () => {
  test("round half even and exact decimal", () => {
    expect(pyRound(0.125, 2)).toBe(0.12);
    expect(pyRound(0.375, 2)).toBe(0.38);
    expect(pyRound(2.5)).toBe(2);
    expect(pyRound(3.5)).toBe(4);
    expect(pyRound(1.005, 2)).toBe(1); // 1.005 is 1.00499999999999989...
    expect(pyRound(-2.675, 2)).toBe(-2.67);
    expect(pyRound(12.345, 1)).toBe(12.3);
  });
  test("mean is the correctly rounded exact mean; median averages the middle pair", () => {
    expect(mean([0.1, 0.2, 0.3])).toBe(0.2); // CPython statistics.mean gives 0.2; naive sum/3 gives 0.20000000000000004
    expect(mean([1, 2, 3, 4])).toBe(2.5);
    expect(mean([-1.5, 1.5])).toBe(0);
    expect(median([5, 1, 3, 2])).toBe(2.5);
  });
});

describe("key + normalisation", () => {
  test("normalise is idempotent and strips digits", () => {
    const n = normaliseNarration("SYNTHETIC UPI/ZOMATO 12345 order");
    expect(n).toBe("UPI/ZOMATO # ORDER");
    expect(normaliseNarration(n)).toBe(n);
  });
  test("recordKey lowers type, uppers mode", () => {
    expect(recordKey({ type: "DEBIT", mode: "upi", narration: "synthetic x 1" })).toEqual(["debit", "UPI", "X #"]);
  });
  test("keyHash is stable lowercase sha256 hex and ignores case/digits like the key does", async () => {
    const a = await keyHash("debit", "UPI", "SYNTHETIC ZOMATO 123");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await keyHash("DEBIT", "upi", "zomato 999")).toBe(a);
    expect(await keyHash("credit", "UPI", "ZOMATO #")).not.toBe(a);
  });
});

describe("derive == kit golden (91 synthetic records)", () => {
  const d = norm(deriveInsights(ledger(), { decider: golden.decider }));
  test("ledger is the golden's 91 records", () => expect(ledger().length).toBe(91));
  test("period, accounts, recordsIn, unclassified", () => {
    expect(d.period).toEqual(golden.period);
    expect(d.accounts).toEqual(golden.accounts);
    expect(d.recordsIn).toBe(golden.recordsIn);
    expect(d.unclassified).toEqual(golden.unclassified);
  });
  test("totals / outflows / inflows / months / topCategories", () => {
    expect(d.totals).toEqual(golden.totals);
    expect(d.outflowsByCategory).toEqual(golden.outflowsByCategory);
    expect(d.inflowsByCategory).toEqual(golden.inflowsByCategory);
    expect(d.months).toEqual(golden.months);
    expect(d.topCategories).toEqual(golden.topCategories);
  });
  test("recurring + labels (recurring flags) + lists", () => {
    expect(d.recurring).toEqual(golden.recurring);
    expect(d.labels).toEqual(golden.labels);
    expect(d.lists).toEqual(golden.lists);
  });
  test("behaviour, block by block", () => {
    const g = golden.behaviour as Record<string, unknown>;
    for (const k of Object.keys(g)) expect([k, (d.behaviour as unknown as Record<string, unknown>)[k]]).toEqual([k, g[k]]);
  });
  // The golden was made with the rules-local decider: uniform nudge probabilities (so severity order
  // wins) and act_today = 0.1. A ranker returning exactly that drives the kit's model path and must
  // reproduce the golden byte for byte; with no ranker the selection is identical minus the act fields.
  const uniform: import("../src/analysis/nudges").Ranker = (cs) => ({ probs: Object.fromEntries(cs.map((c) => [c.id, 0.5])), actToday: 0.1 });
  test("nudges, severity order (no ranker)", () => {
    expect(d.nudges.selected).toEqual(golden.nudges.selected);
    expect(d.nudges).toEqual({ ...golden.nudges, actToday: null, pActToday: null });
  });
  test("nudges, uniform ranker (kit model path) == golden", () => {
    expect(norm(deriveInsights(ledger(), { decider: golden.decider, rank: uniform })).nudges).toEqual(golden.nudges);
  });
  test("whole document == golden", () => expect(norm(deriveInsights(ledger(), { decider: golden.decider, rank: uniform }))).toEqual(norm(golden)));
});

describe("behaviour of the pure derivation", () => {
  test("empty ledger throws", () => expect(() => deriveInsights([])).toThrow(RangeError));
  test("asOf later than the data (within 31 d) is honoured, earlier is ignored", () => {
    const l = ledger();
    expect(deriveInsights(l, { asOf: "2026-10-05" }).behaviour.asOf).toBe("2026-10-05");
    expect(deriveInsights(l, { asOf: "2026-01-01" }).behaviour.asOf).toBe("2026-09-21");
    expect(deriveInsights(l, { asOf: "2026-12-31" }).behaviour.asOf).toBe("2026-09-21");
  });
  test("customer budgets only count for spend categories", () => {
    const b = deriveInsights(ledger(), { budgets: { food: 1000, salary: 5, grocery: -3 } }).behaviour.budgets;
    expect(b.find((x) => x.category === "food")?.source).toBe("customer");
    expect(b.find((x) => x.category === "salary")).toBeUndefined();
  });
  test("an injected ranker is used through the kit's model path", () => {
    const d = deriveInsights(ledger(), { rank: (cs) => ({ probs: Object.fromEntries(cs.map((c, i) => [c.id, i === cs.length - 1 ? 0.9 : 0.01])), actToday: 0.7 }) });
    expect(d.nudges.selection).toBe("model");
    expect(d.nudges.actToday).toBe(true);
    expect(d.nudges.selected[0]!["id"]).toBe(d.nudges.candidates[0]!.id);
  });
});
