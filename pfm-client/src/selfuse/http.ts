/**
 * EnclaveClient over HTTPS to the Account Aggregator's own backend, which is the Airlock "system" for
 * the self-use run: it holds the client credential, starts the `self_use` run with the device's reply
 * key, relays the run's bundle and attestation to the device UNCHANGED (the device verifies them, not
 * the backend), hands in the consent and binding, and returns the sealed reply it cannot open. All calls
 * are outbound from the phone.
 *
 *   POST {base}/v1/selfuse/sessions                  { replyKey }             → { sessionId, bundle, attestation }
 *   POST {base}/v1/selfuse/sessions/{id}/binding     { consentId, binding }   → 202
 *   GET  {base}/v1/selfuse/sessions/{id}/output                                → { suite, enc, ct } | 202 while running
 *   GET  {base}/v1/selfuse/sessions/{id}/record                                → AccessRecord
 *
 * Behind it the backend calls Airlock: POST /v1/workloads/<id>/runs with replyKey, GET /v1/runs/<id>/evidence,
 * PUT /v1/runs/<id>/self-use, PUT /v1/runs/<id>/request, GET /v1/runs/<id>/output, GET /v1/runs/<id>/chain.
 * The mapping is in the integration guide, section 4.1. NO BACKEND IMPLEMENTS THIS YET; the mock in
 * src/mock/attestedEnclave.ts is the only working EnclaveClient.
 */
import { PfmRequestError } from "../pfm/session";
import { TransportError } from "../transport/types";
import type { AccessRecord, EnclaveClient, SessionOffer } from "./attested";
import { isEnvelope, type Envelope } from "./hpke";

export function createHttpEnclaveClient(o: { baseUrl: string; fetch?: typeof fetch; bearer?: () => Promise<string | undefined>; pollMs?: number; timeoutMs?: number }): EnclaveClient {
  const f = o.fetch ?? fetch;
  const base = o.baseUrl.replace(/\/+$/, "");
  const call = async (method: string, path: string, body: unknown, signal?: AbortSignal): Promise<Response> => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    const tok = await o.bearer?.();
    if (tok) headers["authorization"] = `Bearer ${tok}`;
    return f(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
  };
  const refusal = async (r: Response, what: string): Promise<never> => {
    const text = await r.text();
    let errorType = `HTTP ${r.status}`;
    try {
      const j = JSON.parse(text) as { errorType?: unknown };
      if (typeof j.errorType === "string") errorType = j.errorType;
    } catch { /* not JSON */ }
    if (r.status >= 400 && r.status < 500) throw new PfmRequestError(errorType);
    throw new TransportError(`${what}: ${errorType}`, r.status);
  };
  const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res, rej) => { const t = setTimeout(res, ms); signal?.addEventListener("abort", () => { clearTimeout(t); rej(new TransportError("cancelled")); }, { once: true }); });
  return {
    name: `AA backend session API (${base})`,
    async openSession(req, signal): Promise<SessionOffer> {
      const r = await call("POST", "/v1/selfuse/sessions", req, signal);
      if (!r.ok) return refusal(r, "open session");
      const j = (await r.json()) as Partial<SessionOffer>;
      // The bundle is checked on the device (evidence.ts), which names a malformed one; here only that it is there.
      if (typeof j.sessionId !== "string" || !j.bundle || typeof j.bundle !== "object" || typeof j.attestation?.token !== "string" || typeof j.attestation?.mode !== "string") throw new TransportError("open session: malformed response");
      return { sessionId: j.sessionId, bundle: j.bundle, attestation: j.attestation };
    },
    async handIn(sessionId, req, signal): Promise<Envelope> {
      const r = await call("POST", `/v1/selfuse/sessions/${encodeURIComponent(sessionId)}/binding`, req, signal);
      if (!r.ok) return refusal(r, "hand in");
      const deadline = Date.now() + (o.timeoutMs ?? 10 * 60_000);
      for (;;) {
        const out = await call("GET", `/v1/selfuse/sessions/${encodeURIComponent(sessionId)}/output`, undefined, signal);
        if (out.status === 200) {
          const env = await out.json();
          if (!isEnvelope(env)) throw new TransportError("output: not a sealed envelope");
          return env;
        }
        if (out.status !== 202) return refusal(out, "output");
        if (Date.now() > deadline) throw new TransportError("output: timed out waiting for the run");
        await sleep(o.pollMs ?? 2000, signal);
      }
    },
    async accessRecord(sessionId, signal): Promise<AccessRecord> {
      const r = await call("GET", `/v1/selfuse/sessions/${encodeURIComponent(sessionId)}/record`, undefined, signal);
      if (!r.ok) return refusal(r, "record");
      return (await r.json()) as AccessRecord;
    },
  };
}
