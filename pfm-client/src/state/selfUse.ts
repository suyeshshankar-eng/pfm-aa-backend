/**
 * Self-use ("device") mode: the customer is the data recipient and everything
 * happens on this device — no FIU, no enclave, no job, no network call from
 * this app. The decrypted records come from a RecordSource, which in a real
 * deployment is the AA's own client (it generates the keys and decrypts on the
 * device); here it is a synthetic fixture.
 *
 * Limits honoured (see README "Self-use mode" for the citations):
 *   - a refresh is a user tap, never scheduled or automatic
 *   - the raw ledger is dropped SELF_USE_DATA_LIFE_MS after the fetch that produced it
 */
import { classifyRecord } from "../analysis/classify";
import { keyHash, normaliseNarration } from "../analysis/normalise";
import { TAXONOMY_URN } from "../analysis/taxonomy";
import type { LedgerTxn } from "../analysis/types";
import { recordFetch } from "./cadence";
import { emptyLedger, type Ledger } from "./ledger";

/** Maximum data life of the self-use consent template (7 days). A consent may set less. */
export const SELF_USE_DATA_LIFE_MS = 7 * 24 * 3_600_000;

export interface SelfUseRecord {
  synthetic?: boolean;
  txnId: string;
  accountLabel: string;
  type: string;
  mode: string;
  narration: string;
  amount: number;
  date: string;
  timestamp?: string;
  balance?: number;
}

/** Where already-decrypted records come from. Must not leave the device. */
export type RecordSource = () => Promise<SelfUseRecord[]>;

export const fixtureSource: RecordSource = async () =>
  (await import("../mock/fixtures/records-customer-test-001.json")).default as SelfUseRecord[];

/**
 * This reference app handles synthetic data only; anything else is refused before it is stored.
 * The marker is the one every kit fixture carries: a narration that starts with "SYNTHETIC".
 */
export function assertSynthetic(records: readonly SelfUseRecord[]): void {
  for (const r of records) {
    if (!String(r.narration ?? "").startsWith("SYNTHETIC") || r.synthetic === false) {
      throw new Error("Refused: records are not marked synthetic. This app handles synthetic data only.");
    }
  }
}

/** Replace the ledger with the fetched window, labelled on the device. The fetch count carries over. */
export async function ingest(prev: Ledger, records: readonly SelfUseRecord[], now: Date): Promise<Ledger> {
  assertSynthetic(records);
  const txns: LedgerTxn[] = [];
  const seen = new Set<string>();
  for (const r of records) {
    if (seen.has(r.txnId)) continue;
    seen.add(r.txnId);
    txns.push({
      txnId: r.txnId, date: r.date, amount: r.amount, type: r.type.toLowerCase(), mode: r.mode.toUpperCase(),
      narration: normaliseNarration(r.narration), accountLabel: r.accountLabel, ...classifyRecord(r),
      k: (await keyHash(r.type, r.mode, r.narration)).slice(0, 16),
      ...(r.balance !== undefined ? { balance: r.balance } : {}), ...(r.timestamp ? { timestamp: r.timestamp } : {}),
    });
  }
  txns.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)); // stable: arrival order within a day
  const added = txns.filter((t) => !prev.txns.some((p) => p.txnId === t.txnId)).length;
  return {
    ...emptyLedger(), txns, taxonomy: TAXONOMY_URN, watermark: txns.length ? txns[txns.length - 1]!.date : null,
    cadence: recordFetch(prev.cadence, now, added), rawFetchedAt: now.toISOString(),
  };
}

/** True when a self-use ledger has outlived its data life and must be dropped. */
export const expired = (l: Ledger, now: Date): boolean =>
  !!l.rawFetchedAt && now.getTime() - Date.parse(l.rawFetchedAt) >= SELF_USE_DATA_LIFE_MS;

/** Drop the transactions, keep only the fetch count (so the budget is not reset by expiry). */
export const purge = (l: Ledger): Ledger => ({ ...emptyLedger(), cadence: l.cadence });
