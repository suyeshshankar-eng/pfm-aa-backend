import { memoryKeyStore, loadOrCreateDeviceKeys } from "../src/lib/keys";
import { createMockIssuer } from "../src/mock/issuer";
import { createMockTransport } from "../src/mock/transport";
import type { MockTrust } from "../src/mock/enclave";
import { resolveNames } from "../src/transport/names";
import { requestInsights, type SessionDeps } from "../src/pfm/session";
import type { Transport } from "../src/transport/types";

export const names = resolveNames("sandbox", "pfm");

export async function rig(opts: { wrap?: (t: Transport) => Transport; accountLabels?: string[]; transport?: (trust: MockTrust) => Transport } = {}) {
  const keys = await loadOrCreateDeviceKeys(memoryKeyStore());
  const issuer = await createMockIssuer();
  const trust: MockTrust = { issuerJwk: issuer.publicJwk, workloadAudience: names.audience, seen: new Set() };
  const base = opts.transport ? opts.transport(trust) : createMockTransport({ trust, latencyMs: 0 });
  const deps: SessionDeps = {
    keys,
    transport: opts.wrap ? opts.wrap(base) : base,
    credentials: (holder) => issuer.issue(holder, { accountLabels: opts.accountLabels }),
    audience: names.audience,
  };
  return { deps, trust, issuer, keys, run: () => requestInsights(deps) };
}
