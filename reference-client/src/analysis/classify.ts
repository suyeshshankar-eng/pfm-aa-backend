/**
 * On-device classifier — port of pfm-tee-kit/pfm/decider/rules_local.py
 * (keywords-1) with the threshold step of pfm/classify.py `decide_key`.
 * No model, no I/O. First matching rule wins, in the kit's order; a miss is
 * "other" at p = 0.5, which falls under the threshold and becomes `unclassified`.
 *
 * This is the kit's deterministic FLOOR, not its production decider. It exists
 * so the self-use ("device") mode can label transactions without any enclave.
 * RULES and ESSENTIAL must change together with the kit.
 */
import { normaliseNarration } from "./normalise";
import { CATEGORY_IDS, UNCLASSIFIED } from "./taxonomy";
import type { LedgerTxn } from "./types";

export const CLASSIFIER = { backend: "rules-local", version: "keywords-1" } as const;
/** Kit default PFM_PROB_THRESHOLD. */
export const DEFAULT_THRESHOLD = 0.6;

const RULES: ReadonlyArray<readonly [readonly string[], string]> = [
  [["GROCERY", "KIRANA", "SUPERMARKET"], "grocery"],
  [["FOOD", "RESTAURANT", "CAFE"], "food"],
  [["RIDE", "METRO", "FUEL", "TAXI", "BUS"], "transport"],
  [["SHOPPING", "STORE ONLINE"], "shopping"],
  [["UTILITY", "ELECTRICITY", "RECHARGE", "BROADBAND", "WATER BILL", "GAS BILL"], "utilities"],
  [["RENT"], "rent"],
  [["EMI", "LOAN"], "emi"],
  [["SIP", "MUTUAL FUND", "STOCK", "PPF", "NPS"], "investment"],
  [["INSURANCE", "PREMIUM"], "insurance"],
  [["PHARMACY", "HOSPITAL", "CLINIC", "DOCTOR"], "health"],
  [["SCHOOL", "COLLEGE", "TUITION", "FEES"], "education"],
  [["STREAMING", "CINEMA", "OTT", "SUBSCRIPTION"], "entertainment"],
  [["ATM", "CASH"], "cash"],
  [["CHARGES", "PENALTY"], "fees"],
  [["SALARY", "PENSION"], "salary"],
  [["INTEREST", "DIVIDEND"], "interest"],
  [["REFUND", "REVERSAL", "CASHBACK"], "refund"],
  [["TRANSFER", "TOP UP"], "transfer"],
];
const ESSENTIAL: ReadonlySet<string> = new Set(["grocery", "utilities", "rent", "emi", "insurance", "health", "education", "fees"]);
const CATEGORIES: ReadonlySet<string> = new Set(CATEGORY_IDS);
const BANDS: ReadonlyArray<readonly [number, string]> = [[500, "under 500"], [2000, "500 to 2,000"], [10000, "2,000 to 10,000"], [50000, "10,000 to 50,000"], [Infinity, "over 50,000"]];

export interface RawRecord {
  type: string;
  mode: string;
  narration: string;
  amount: number;
}

/** The kit's `state_for`: the rules match on this whole string (so the rail, e.g. ATM, counts). */
export function stateFor(r: RawRecord): string {
  const kind = String(r.type ?? "").toLowerCase() === "debit" ? "debit" : "credit";
  const v = Math.abs(Number(r.amount ?? 0));
  const band = (BANDS.find(([limit]) => v < limit) ?? BANDS[BANDS.length - 1]!)[1];
  return `Bank ${kind} via ${String(r.mode ?? "OTHERS").toUpperCase()}, amount band INR ${band}. Narration: ${normaliseNarration(r.narration)}`;
}

export function classifyRecord(r: RawRecord, threshold = DEFAULT_THRESHOLD): Pick<LedgerTxn, "category" | "p" | "essential"> {
  const text = stateFor(r).toUpperCase();
  const hit = RULES.find(([keys, cat]) => CATEGORIES.has(cat) && keys.some((k) => text.includes(k)))?.[1];
  const p = hit ? 0.9 : 0.5;
  return { category: p < threshold ? UNCLASSIFIED : (hit ?? "other"), p, essential: hit !== undefined && ESSENTIAL.has(hit) };
}
