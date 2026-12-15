/**
 * Attested self-use, Airlock `self_use` run mode (Octic ADR 0041, plan 066 Part 2), from the app's side.
 * The enclave is the customer's AA-client device for one access. The app asks, verifies, confirms,
 * creates the consent, has the AA bind the enclave's device key, hands both in, and opens the reply.
 * The app never makes the FI request and never handles financial information in any form.
 *
 *   2   open a self-use session, sending the device's X25519 reply key (JWK)   enclave.openSession
 *   3-4 session bundle (fetch key, device key thumbprint, reply key, run id,    (returned, with the raw
 *       manifest digest) + raw attestation                                       attestation)
 *   5   verify on the device: bundle, reply key, expiry, hardware, nonce,       verifyAttestation
 *       debug, agent, signed approved list
 *   6   show the customer what was verified; confirm                            confirm(summary)
 *   7   self-use consent, purpose 102                                           aa.createConsent  ← Saafe
 *   8   the AA binds the enclave's device key to this consent and run           aa.bind           ← Saafe
 *   9   consent id and binding to the run                                       enclave.handIn
 *  10-13 the enclave checks the binding and consent, fetches as the bound       (inside the run)
 *       device, masks, runs the agent, seals the answer to the reply key
 *  14   open it on this device; fetch the access record                         hpke.open, enclave.accessRecord
 *
 * The two interfaces below are the integration surface. `SelfUseAa` is Saafe's: its existing self-use
 * consent code plus the new binding call. `EnclaveClient` is Saafe's backend session API in front of
 * Airlock (http.ts); the mock in src/mock/attestedEnclave.ts implements both in-process.
 *
 * Design only, not permitted today: ReBIT §5.3 requires on-device keys and decryption. Synthetic data only.
 */
import { b64u, fromUtf8 } from "../lib/bytes";
import type { DeviceKeys } from "../lib/keys";
import type { Insights } from "../pfm/session";
import { ReplyShapeError } from "../pfm/validate";
import type { OnEvent } from "../transport/types";
import { normaliseAnswer } from "./answer";
import type { OkpJwk, SelfUseBundle } from "./bundle";
import { verifyAttestation, type Attestation, type AttestationPolicy, type VerifiedAttestation } from "./evidence";
import { isEnvelope, open, replyInfo, type Envelope } from "./hpke";

/** CT019 "Self Use Financial Information". */
export const SELF_USE_PURPOSE_CODE = "102";

/** Steps 2 to 4: what the backend returns when a session is opened, bundle and attestation unchanged. */
export interface SessionOffer {
  sessionId: string;
  bundle: SelfUseBundle;
  attestation: Attestation;
}

/** Step 14: built by the backend from the run's chain. Contains no financial information. */
export interface AccessRecord {
  runId: string;
  at: string;
  ukiDigest: string;
  agentManifestDigest: string;
  consentId: string;
  receipts: Array<{ type: string; at?: string }>;
}

export interface EnclaveClient {
  readonly name: string;
  openSession(req: { replyKey: OkpJwk }, signal?: AbortSignal): Promise<SessionOffer>;
  /** Hands in the consent id and binding; returns the sealed reply, Airlock's `{suite, enc, ct}`, info `airlock.reply.v1|<run_id>|<manifest_digest>`. */
  handIn(sessionId: string, req: { consentId: string; binding: string }, signal?: AbortSignal): Promise<Envelope>;
  accessRecord?(sessionId: string, signal?: AbortSignal): Promise<AccessRecord>;
}

/**
 * Steps 7 and 8, Saafe's AA. `createConsent` is the existing self-use consent flow (purpose 102, DataLife
 * at most 7 days); it resolves once the customer has approved. `bind` asks the AA to bind the device key
 * the attested bundle names to that consent and run, and returns the binding (a compact JWS). The AA
 * checks the attestation against the bundle's nonce itself and takes the device key and run from the
 * bundle, never from anything else the caller says (Airlock's stand-in: `POST /sandbox/bindings`).
 */
export interface SelfUseAa {
  readonly name: string;
  createConsent(purposeCode: string, signal?: AbortSignal): Promise<string>;
  bind(req: { consentId: string; bundle: SelfUseBundle; attestation: Attestation }, signal?: AbortSignal): Promise<string>;
}

export interface AttestedDeps {
  keys: DeviceKeys;
  enclave: EnclaveClient;
  aa: SelfUseAa;
  policy: AttestationPolicy;
  /** Step 6. Return false to stop: nothing has been requested from the AA yet. */
  confirm: (verified: VerifiedAttestation) => Promise<boolean>;
  now?: () => number;
}

export interface AttestedResult {
  insights: Insights;
  /** The decrypted answer as the agent returned it. */
  raw: unknown;
  /** The sealed envelope as received; the only form that is persisted. */
  sealed: Envelope;
  verified: VerifiedAttestation;
  consentId: string;
  accessRecord: AccessRecord | null;
}

export class DeclinedError extends Error {
  override name = "DeclinedError";
  constructor() {
    super("the customer did not confirm");
  }
}

export class ReplyError extends Error {
  override name = "ReplyError";
  constructor(readonly code: "envelope" | "open" | "shape") {
    super(code);
  }
}

/** The device's session reply key as the JWK Airlock's start run takes. */
export const sessionReplyKey = (keys: DeviceKeys): OkpJwk => ({ kty: "OKP", crv: "X25519", x: b64u(keys.session.pub) });

/** Open a sealed reply for the run and agent the device verified. Used live and when re-opening a stored result. */
export async function openSealedReply(keys: DeviceKeys, sealed: unknown, runId: string, agentManifestDigest: string): Promise<{ raw: unknown; insights: Insights }> {
  if (!isEnvelope(sealed)) throw new ReplyError("envelope");
  let raw: unknown;
  try {
    raw = JSON.parse(fromUtf8(await open(keys.session, sealed, replyInfo(runId, agentManifestDigest))));
  } catch {
    throw new ReplyError("open");
  }
  try {
    return { raw, insights: normaliseAnswer(raw) };
  } catch (e) {
    if (e instanceof ReplyShapeError) throw new ReplyError("shape");
    throw e;
  }
}

export async function runAttestedSelfUse(d: AttestedDeps, onEvent?: OnEvent, signal?: AbortSignal): Promise<AttestedResult> {
  const say = onEvent ?? (() => undefined);
  const replyKey = sessionReplyKey(d.keys);

  const offer = await d.enclave.openSession({ replyKey }, signal);
  const verified = await verifyAttestation(offer.attestation, offer.bundle, replyKey, d.policy);
  say(`evidence verified on this device: run ${verified.runId.slice(0, 8)}…, agent ${verified.agentManifestDigest.slice(0, 19)}…, reply key in the bundle`);

  if (!(await d.confirm(verified))) throw new DeclinedError();
  say("customer confirmed: processing outside the device, in the verified enclave");

  const consentId = await d.aa.createConsent(SELF_USE_PURPOSE_CODE, signal);
  if (typeof consentId !== "string" || !consentId) throw new Error("AA returned no consent id");
  // The bundle just verified, unchanged: the AA binds the device key and run it names, nothing else.
  const binding = await d.aa.bind({ consentId, bundle: offer.bundle, attestation: offer.attestation }, signal);
  say(`AA bound device key ${verified.deviceKeyJkt.slice(0, 12)}… to consent ${consentId} for this run`);

  const sealed = await d.enclave.handIn(offer.sessionId, { consentId, binding }, signal);
  const r = await openSealedReply(d.keys, sealed, verified.runId, verified.agentManifestDigest);
  say("result opened on this device with the session reply key");
  let accessRecord: AccessRecord | null = null;
  if (d.enclave.accessRecord) {
    try {
      accessRecord = await d.enclave.accessRecord(offer.sessionId, signal);
    } catch (e) {
      say(`access record not available: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { insights: r.insights, raw: r.raw, sealed, verified, consentId, accessRecord };
}
