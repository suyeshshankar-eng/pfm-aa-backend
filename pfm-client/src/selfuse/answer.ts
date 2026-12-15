/**
 * The agent's answer is the agent builder's to define (as the Airlock mode already says). Two shapes are
 * rendered: this kit's insights document (schema urn:sahamati:pfm-insights:2) and the PFM Categorisation
 * Agent's `{ transactions[], summary }` (pfm_agent v3, Octic sandbox). Anything else is kept raw and
 * shown as JSON. Narrations stay untrusted strings.
 */
import { checkInsights, ReplyShapeError } from "../pfm/validate";
import type { Insights } from "../pfm/session";

export const AGENT_ANSWER_SCHEMA = "urn:octic:pfm-agent-answer:1";

interface AgentAnswer {
  transactions: Array<{ date: string; amount: number; narration: string; category: string }>;
  summary: { total_income: number; total_spend: number; net_cashflow: number; top_categories: Array<{ category: string; amount: number }> };
}

const isRec = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

const isAgentAnswer = (x: unknown): x is AgentAnswer => {
  if (!isRec(x) || !Array.isArray(x["transactions"]) || !isRec(x["summary"])) return false;
  const s = x["summary"] as Record<string, unknown>;
  return num(s["total_income"]) && num(s["total_spend"]) && (x["transactions"] as unknown[]).every((t) => isRec(t) && typeof t["date"] === "string" && num(t["amount"]) && typeof t["category"] === "string");
};

/** Normalise a decrypted answer to the insights shape the renderer takes. Throws ReplyShapeError when neither shape fits. */
export function normaliseAnswer(raw: unknown): Insights {
  try {
    checkInsights(raw);
    return raw as Insights;
  } catch (e) {
    if (!(e instanceof ReplyShapeError)) throw e;
  }
  if (!isAgentAnswer(raw)) throw new ReplyShapeError("answer shape");
  const by = new Map<string, { total: number; count: number }>();
  const months = new Map<string, { spend: number; income: number }>();
  for (const t of raw.transactions) {
    const m = t.date.slice(0, 7);
    const mo = months.get(m) ?? { spend: 0, income: 0 };
    if (t.category === "TRANSFER_INTERNAL") continue; // as the agent's own summary does
    if (t.amount < 0) {
      const c = by.get(t.category) ?? { total: 0, count: 0 };
      c.total += -t.amount;
      c.count += 1;
      by.set(t.category, c);
      mo.spend += -t.amount;
    } else if (t.amount > 0) mo.income += t.amount;
    months.set(m, mo);
  }
  const spend = raw.summary.total_spend;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    schema: AGENT_ANSWER_SCHEMA,
    period: raw.transactions.length ? { from: raw.transactions.reduce((a, t) => (t.date < a ? t.date : a), raw.transactions[0]!.date), to: raw.transactions.reduce((a, t) => (t.date > a ? t.date : a), raw.transactions[0]!.date) } : null,
    accounts: [],
    recordsIn: raw.transactions.length,
    totals: { spend: r2(spend), income: r2(raw.summary.total_income), savingsRatePct: raw.summary.total_income > 0 ? r2(((raw.summary.total_income - spend) / raw.summary.total_income) * 100) : null, essentialSharePct: null },
    outflowsByCategory: [...by.entries()].map(([category, c]) => ({ category, total: r2(c.total), count: c.count, sharePct: spend > 0 ? r2((c.total / spend) * 100) : null })).sort((a, b) => b.total - a.total),
    months: [...months.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([month, v]) => ({ month, spend: r2(v.spend), income: r2(v.income), net: r2(v.income - v.spend), spendDeltaPct: null })),
    decider: { backend: "pfm-agent", version: "v3" },
  };
}
