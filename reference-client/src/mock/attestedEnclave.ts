/**
 * MOCK attested enclave and MOCK AA for an Airlock `self_use` run (Octic ADR 0041), in-process, no network.
 * Exists so the app's half (open session → verify → confirm → consent → bind → hand in → open) can be
 * built and tested against Airlock's formats without a run. A green run proves the app does its steps; it
 * proves nothing about an enclave, a TDX quote, an AA or a FIP.
 *
 * What it imitates, and how honestly:
 *   - the session bundle: Airlock's `airlock.attestation.v1` self-use bundle, byte-compatible (the nonce
 *     test reproduces Airlock's fixture). `enc_key` and `sig_key` are random bytes: the app never uses them.
 *   - the device key: a P-256 pair per run; `device_key_jkt` is its RFC 7638 thumbprint.
 *   - the attestation: `{ mode: "mock", token }`, the token a JWS by a key standing in for the hardware
 *     root, over the measurements a real verifier would extract from the vTPM and TDX quotes.
 *   - the approved list: Airlock's `airlock.approved.v1`, typ airlock-approved+jwt, by a stand-in list signer.
 *   - the AA: `createConsent` signs a self-use consent artefact; `bind` does what Airlock's sandbox AA
 *     (`POST /sandbox/bindings`) does: checks the attestation against the bundle's nonce and binds the
 *     device key and run the bundle names, `airlock-binding+jwt`, 4 minutes.
 *   - the enclave at hand-in: checks the binding as Airlock does (reasons binding_malformed, _signature,
 *     _run, _key, _expired, _consent), then "fetches as the bound device" (no DPoP or ReBIT crypto here:
 *     those are between the enclave and the AA, not the app), checks the consent (signed, purpose 102,
 *     DataLife at most 7 days, in date, the one the binding names), decrypts, runs the agent, seals.
 *     Refusal names are Airlock's (internal/selfuse and internal/consent); the mock's own are
 *     ConsentUnknownError, fi_decrypt and RecordUnknownError.
 *   - the bank: the synthetic records sealed to `fi_dh_key` with the Airlock HPKE envelope. A real FIP
 *     encrypts per ReBIT (X25519 ECDH + AES-GCM); that is the enclave's concern.
 *   - the reply: Airlock's envelope to `reply_key`, info airlock.reply.v1|run_id|manifest_digest.
 */
import { calculateJwkThumbprint, CompactSign, compactVerify, exportJWK, generateKeyPair, importJWK, type JWK } from "jose";
import { deriveInsights, INSIGHTS_SCHEMA } from "../analysis/derive";
import { b64, b64u, b64uDecode, fromUtf8, utf8 } from "../lib/bytes";
import type { P256PublicJwk } from "../lib/didkey";
import { BUNDLE_SCHEMA, bundleNonce, isSelfUseBundle, type OkpJwk, type SelfUseBundle } from "../selfuse/bundle";
import { APPROVED_JWS_TYP, APPROVED_LIST_SCHEMA, type Attestation, type AttestationPolicy, type EvidenceVerifier, type Measurements, type TrustRoots } from "../selfuse/evidence";
import { generateX25519, isEnvelope, open, replyInfo, seal, type X25519KeyPair } from "../selfuse/hpke";
import type { AccessRecord, EnclaveClient, SelfUseAa, SessionOffer } from "../selfuse/attested";
import { assertSynthetic, ingest, type SelfUseRecord } from "../state/selfUse";
import { emptyLedger } from "../state/ledger";
import { EnclaveRefusal } from "./enclave";
import records from "./fixtures/records-customer-test-001.json";

export const MOCK_NODE_IMAGE = "airlock-node-mock-1-0-0";
export const MOCK_UKI_DIGEST = "sha256:" + "a1".repeat(32);
export const MOCK_AGENT_DIGEST = "sha256:" + "0c".repeat(32);
export const MOCK_CONSENT_ID = "SYNTHETIC-CONSENT-SELFUSE-0001";
export const BINDING_TYP = "airlock-binding+jwt";
/** Airlock's selfuse.MaxBindingLife. */
export const MAX_BINDING_LIFE_S = 300;
const BINDING_LIFE_S = 240; // the sandbox AA's
const FIP_INFO = (nonce: string) => `mock-fip.v1|${nonce}`;

export interface BindingClaims {
  cnf: { jkt: string };
  consent_id: string;
  run_id: string;
  iat: number;
  exp: number;
}

export interface MockAttestedOpts {
  records?: SelfUseRecord[];
  consentId?: string;
  /** Purpose code the mock AA writes into the consent artefact (default: the one the app asks for). */
  purposeCode?: string;
  /** DataLife in days the mock AA writes into the consent artefact (default 7). */
  dataLifeDays?: number;
  /** Answer the agent's `{transactions, summary}` shape instead of this kit's insights document. */
  answerShape?: "insights" | "agent";
  now?: () => number;
  /** Test seams: what the enclave reports or does wrong. */
  tamper?: {
    /** Put this reply key in the bundle instead of the device's (a relay substituting its own). */
    replyKey?: OkpJwk;
    /** Sign the evidence over this nonce instead of the bundle's. */
    nonce?: string;
    debug?: boolean;
    /** Measured agent digest differs from the bundle's. */
    measuredAgent?: string;
    /** Measured UKI not on the approved list. */
    ukiDigest?: string;
    /** Expired fetch key. */
    fetchKeyExpired?: boolean;
    /** Leave `device_key_jkt` out: a bundle with some but not all self-use fields. */
    dropDeviceKey?: boolean;
  };
}

export interface MockAttested {
  enclave: EnclaveClient;
  aa: SelfUseAa;
  policy: AttestationPolicy;
  /** The AA's consent signer and binding key, as the manifest's `consentSigner` and `selfUseBindingKey` carry them. */
  consentSigner: P256PublicJwk;
  bindingKey: P256PublicJwk;
  /** Sign a binding with the AA's key (or a foreign one), for tests that hand in a bad one. */
  mintBinding(claims: BindingClaims, o?: { foreignKey?: boolean; typ?: string }): Promise<string>;
  /** Sessions still holding a fetch key (0 after each completed access). */
  keysHeld(): number;
  /** Calls the enclave made to the AA as the bound device. */
  aaFetches(): number;
}

const toJwk = async (k: CryptoKey): Promise<P256PublicJwk> => { const j = await exportJWK(k); return { kty: "EC", crv: "P-256", x: j.x!, y: j.y! }; };
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** Verifies the mock's attestation token. Stands in for vTPM/TDX verification; proves nothing about hardware. */
export const mockVerifier: EvidenceVerifier = {
  name: "mock evidence verifier (JWS by a stand-in root; not hardware)",
  async verify(attestation, roots: TrustRoots): Promise<Measurements> {
    const token = (attestation as Partial<Attestation> | null)?.token;
    if (typeof token !== "string") throw new Error("attestation is not the mock's");
    const { payload } = await compactVerify(token, await importJWK(roots.hardware as JWK, "ES256"), { algorithms: ["ES256"] });
    return JSON.parse(fromUtf8(payload)) as Measurements;
  },
};

/** Airlock's selfuse.VerifyBinding, for the mock enclave. Returns the reason it refuses, or the claims. */
export async function checkBinding(raw: string, aaKey: P256PublicJwk, wantJkt: string, wantRunId: string, nowMs: number): Promise<{ reason: string } | { claims: BindingClaims }> {
  let claims: BindingClaims;
  try {
    const { payload, protectedHeader } = await compactVerify(raw, await importJWK(aaKey as JWK, "ES256"), { algorithms: ["ES256"] });
    if (protectedHeader.typ !== BINDING_TYP) return { reason: "binding_malformed" };
    claims = JSON.parse(fromUtf8(payload)) as BindingClaims;
  } catch (e) {
    return { reason: raw.split(".").length === 3 && (e as { code?: string }).code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" ? "binding_signature" : "binding_malformed" };
  }
  const now = nowMs / 1000;
  if (claims.run_id !== wantRunId) return { reason: "binding_run" };
  if (!claims.cnf?.jkt || claims.cnf.jkt !== wantJkt) return { reason: "binding_key" };
  if (!claims.consent_id) return { reason: "binding_consent" };
  if (!claims.iat || !claims.exp || claims.iat > now + 30 || !(now < claims.exp) || claims.exp - claims.iat > MAX_BINDING_LIFE_S) return { reason: "binding_expired" };
  return { claims };
}

export async function createMockAttested(o: MockAttestedOpts = {}): Promise<MockAttested> {
  const now = () => o.now?.() ?? Date.now();
  const es = () => generateKeyPair("ES256", { extractable: true });
  const [listSigner, hardwareRoot, aaConsent, aaBinding, foreign] = await Promise.all([es(), es(), es(), es(), es()]);
  const sign = (key: CryptoKey, claims: unknown, header: Record<string, string> = {}) => new CompactSign(utf8(JSON.stringify(claims))).setProtectedHeader({ alg: "ES256", ...header }).sign(key);
  const roots: TrustRoots = { listSigner: await toJwk(listSigner.publicKey), hardware: await toJwk(hardwareRoot.publicKey) };
  const approvedList = await sign(listSigner.privateKey, { schema: APPROVED_LIST_SCHEMA, issued_at: new Date(now()).toISOString(), pairs: [{ node_image: MOCK_NODE_IMAGE, uki_digest: MOCK_UKI_DIGEST, agent_manifest_digest: MOCK_AGENT_DIGEST }] }, { kid: "mock-list", typ: APPROVED_JWS_TYP });
  const policy: AttestationPolicy = { roots, approvedList, verifier: mockVerifier, requireNonDebug: true, now };
  const consentSigner = await toJwk(aaConsent.publicKey);
  const bindingKey = await toJwk(aaBinding.publicKey);
  const mintBinding = (claims: BindingClaims, m: { foreignKey?: boolean; typ?: string } = {}) => sign(m.foreignKey ? foreign.privateKey : aaBinding.privateKey, claims, { typ: m.typ ?? BINDING_TYP });

  interface Session { runId: string; fiKey: X25519KeyPair; bundle: SelfUseBundle }
  const sessions = new Map<string, Session>();
  const handedIn = new Set<string>();
  const consents = new Map<string, string>(); // consent id → signed artefact, the AA's store
  const recordsBySession = new Map<string, AccessRecord>();
  let fetches = 0;
  const refuse = (t: string): never => {
    throw new EnclaveRefusal(t);
  };

  /** The AA serving the bound device: the consent artefact and the FI, sealed to the fetch key. */
  async function aaServeBoundDevice(consentId: string, fiKey: OkpJwk, nonce: string) {
    fetches += 1;
    const artefact = consents.get(consentId);
    if (!artefact) return refuse("ConsentUnknownError");
    const encryptedFI = JSON.stringify(await seal(b64uDecode(fiKey.x), FIP_INFO(nonce), utf8(JSON.stringify(o.records ?? (records as SelfUseRecord[])))));
    return { artefact, fi: { ver: "2.0.0", consentId, FI: [{ fipID: "SYNTHETIC-FIP-001", data: [{ linkRefNumber: "SYNTHETIC-LINK-001", maskedAccNumber: "XXXXXXXX1234", encryptedFI }] }] } };
  }

  const enclave: EnclaveClient = {
    name: "mock attested enclave (no network)",
    async openSession({ replyKey }): Promise<SessionOffer> {
      const fiKey = await generateX25519();
      const device = await es();
      const runId = hex(rand(16));
      const okp = (crv: string, x: Uint8Array): OkpJwk => ({ kty: "OKP", crv, x: b64u(x) });
      const bundle: SelfUseBundle = {
        "airlock.bundle": BUNDLE_SCHEMA, run_id: runId, manifest_digest: MOCK_AGENT_DIGEST, environment: "sandbox",
        enc_key: okp("X25519", rand(32)), sig_key: okp("Ed25519", rand(32)), fi_dh_key: okp("X25519", fiKey.pub),
        fi_key_nonce: b64(rand(32)), fi_key_expiry: new Date(now() + (o.tamper?.fetchKeyExpired ? -60_000 : 30 * 60_000)).toISOString().replace(/\.\d{3}Z$/, "Z"),
        device_key_jkt: await calculateJwkThumbprint(await exportJWK(device.publicKey), "sha256"), reply_key: o.tamper?.replyKey ?? replyKey,
      };
      if (o.tamper?.dropDeviceKey) delete (bundle as Partial<SelfUseBundle>).device_key_jkt;
      const m: Measurements = { nonce: o.tamper?.nonce ?? (await bundleNonce(bundle)), ukiDigest: o.tamper?.ukiDigest ?? MOCK_UKI_DIGEST, agentManifestDigest: o.tamper?.measuredAgent ?? MOCK_AGENT_DIGEST, debug: o.tamper?.debug ?? false, platform: "mock TDX (not hardware)" };
      const sessionId = crypto.randomUUID();
      sessions.set(sessionId, { runId, fiKey, bundle });
      return { sessionId, bundle, attestation: { mode: "mock", token: await sign(hardwareRoot.privateKey, m) } };
    },
    async handIn(sessionId, { consentId, binding }) {
      if (handedIn.has(sessionId)) return refuse("SELF_USE_HAND_IN_EXISTS");
      const s = sessions.get(sessionId);
      if (!s) return refuse("RUN_NOT_OPEN");
      handedIn.add(sessionId);
      try {
        // 10. the binding (binding.refused: nothing is fetched)
        const b = await checkBinding(binding, bindingKey, s.bundle.device_key_jkt, s.runId, now());
        if ("reason" in b) return refuse(b.reason);
        if (b.claims.consent_id !== consentId) return refuse("binding_consent");
        // 11. fetch as the bound device; 10. the consent artefact
        const got = await aaServeBoundDevice(b.claims.consent_id, s.bundle.fi_dh_key, s.bundle.fi_key_nonce);
        let consent: { consentId?: unknown; Purpose?: { code?: unknown }; DataLife?: { unit?: unknown; value?: unknown }; consentStart?: unknown; consentExpiry?: unknown };
        try {
          const { payload } = await compactVerify(got.artefact, await importJWK(consentSigner as JWK, "ES256"), { algorithms: ["ES256"] });
          consent = JSON.parse(fromUtf8(payload));
        } catch {
          return refuse("consent_signature_invalid");
        }
        if (consent.consentId !== b.claims.consent_id) return refuse("consent_id_mismatch");
        if (String(consent.Purpose?.code) !== "102") return refuse("consent_purpose_not_permitted");
        if (consent.DataLife?.unit !== "DAY" || !(Number(consent.DataLife?.value) <= 7)) return refuse("consent_data_life_exceeded");
        if (!(Date.parse(String(consent.consentStart)) <= now())) return refuse("consent_not_yet_valid");
        if (!(now() < Date.parse(String(consent.consentExpiry)))) return refuse("consent_expired");
        // 12. decrypt, run the agent
        const rows: SelfUseRecord[] = [];
        for (const blob of got.fi.FI.flatMap((f) => f.data.map((d) => d.encryptedFI))) {
          const env: unknown = JSON.parse(blob);
          if (!isEnvelope(env)) return refuse("fi_decrypt");
          rows.push(...(JSON.parse(fromUtf8(await open(s.fiKey, env, FIP_INFO(s.bundle.fi_key_nonce)))) as SelfUseRecord[]));
        }
        assertSynthetic(rows);
        const txns = (await ingest(emptyLedger(), rows, new Date(now()))).txns;
        const answer: unknown = o.answerShape === "agent" ? agentAnswer(txns) : { ...deriveInsights(txns, { decider: { backend: "mock-attested-enclave", version: "rules-local" } }), schema: INSIGHTS_SCHEMA };
        // 13. seal to the reply key in the bundle, under the run and manifest
        const sealed = await seal(b64uDecode(s.bundle.reply_key.x), replyInfo(s.runId, s.bundle.manifest_digest), utf8(JSON.stringify(answer)));
        const at = new Date(now()).toISOString();
        recordsBySession.set(sessionId, { runId: s.runId, at, ukiDigest: MOCK_UKI_DIGEST, agentManifestDigest: s.bundle.manifest_digest, consentId: b.claims.consent_id,
          receipts: ["enclave.attested", "request.verified", "binding.verified", "consent.fetched", "consent.verified", "fi.requested", "fi.received", "consent.applied", "input.decrypted", "workload.started", "output.released", "data.deleted"].map((type) => ({ type, at })) });
        return sealed;
      } finally {
        s.fiKey.priv.fill(0); // keys do not outlive the access, whatever happened
        sessions.delete(sessionId);
      }
    },
    async accessRecord(sessionId) {
      const r = recordsBySession.get(sessionId);
      if (!r) throw new EnclaveRefusal("RecordUnknownError");
      return r;
    },
  };

  const aa: SelfUseAa = {
    name: "mock AA (synthetic consent and binding)",
    async createConsent(purposeCode) {
      const consentId = o.consentId ?? MOCK_CONSENT_ID;
      consents.set(consentId, await sign(aaConsent.privateKey, {
        ver: "2.0.0", consentId, consentStart: new Date(now()).toISOString(), consentExpiry: new Date(now() + 365 * 86_400_000).toISOString(),
        Purpose: { code: o.purposeCode ?? purposeCode, text: "Self Use Financial Information" }, FIDataRange: { from: "2026-06-01T00:00:00Z", to: "2026-09-22T00:00:00Z" },
        DataLife: { unit: "DAY", value: o.dataLifeDays ?? 7 }, fiTypes: ["DEPOSIT"],
      }));
      return consentId;
    },
    async bind({ consentId, bundle, attestation }) {
      // As Airlock's sandbox AA: verify the attestation against the bundle's own nonce, bind what the bundle names.
      if (!isSelfUseBundle(bundle)) throw new EnclaveRefusal("binding: not a self-use bundle");
      const m = await mockVerifier.verify(attestation, roots).catch(() => null);
      if (!m || m.nonce !== (await bundleNonce(bundle))) throw new EnclaveRefusal("binding: the run's evidence did not verify");
      const iat = Math.floor(now() / 1000);
      return mintBinding({ cnf: { jkt: bundle.device_key_jkt }, consent_id: consentId, run_id: bundle.run_id, iat, exp: iat + BINDING_LIFE_S });
    },
  };

  return { enclave, aa, policy, consentSigner, bindingKey, mintBinding, keysHeld: () => sessions.size, aaFetches: () => fetches };
}

/** The PFM Categorisation Agent's answer shape (pfm_agent v3 `categorise_and_summarise`), from labelled rows. */
function agentAnswer(txns: Array<{ date: string; amount: number; narration: string; category: string }>) {
  let income = 0, spend = 0;
  const by = new Map<string, number>();
  const transactions = txns.map((t) => {
    const category = t.category === "transfer" ? "TRANSFER_INTERNAL" : t.category.toUpperCase();
    if (category !== "TRANSFER_INTERNAL") {
      if (t.amount > 0) income += t.amount;
      else if (t.amount < 0) { spend += -t.amount; by.set(category, (by.get(category) ?? 0) + -t.amount); }
    }
    return { date: t.date, amount: t.amount, narration: t.narration, category };
  });
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const top = [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([category, amount]) => ({ category, amount: r2(amount) }));
  return { transactions, summary: { total_income: r2(income), total_spend: r2(spend), net_cashflow: r2(income - spend), top_categories: top } };
}
