/**
 * Step 5: the device checks the enclave's evidence itself. It does not rely on Airlock's `verdict`, a
 * token issued by a third party, or the backend having checked anything. It checks:
 *
 *   bundle     well formed (bundle.ts), carries THIS device's reply key and an unexpired fetch key
 *   hardware   the vTPM quote against the cloud provider's root and the TDX quote against Intel's root,
 *              the event log replayed to the measurements; the TD is not in debug mode
 *   nonce      the evidence nonce equals hex(SHA-256(JCS(bundle)))
 *   images     the measured UKI digest and agent manifest digest are a pair on Airlock's signed approved
 *              list (`GET /.well-known/airlock-approved.json`, typ airlock-approved+jwt), and the bundle
 *              names that same agent
 *
 * The hardware step is an `EvidenceVerifier`. Octic's `airlock seal` / `airlock verify-evidence` performs
 * it on a computer; the same checks have to run on the phone. This reference ships the policy, the nonce
 * and list checks, and a MOCK verifier. A device-side TDX/vTPM verifier is not in this repo.
 */
import { compactVerify, importJWK, type JWK } from "jose";
import { fromUtf8 } from "../lib/bytes";
import type { P256PublicJwk } from "../lib/didkey";
import { bundleNonce, isSelfUseBundle, type OkpJwk } from "./bundle";

/** What the hardware evidence, once verified, says. */
export interface Measurements {
  nonce: string;
  ukiDigest: string;
  agentManifestDigest: string;
  debug: boolean;
  /** Free text the UI shows, such as the TCB or platform name. */
  platform?: string;
}

/** Airlock's session attestation, as `GET /v1/runs/{id}/evidence` returns it. */
export interface Attestation {
  mode: string;
  token: string;
}

export interface TrustRoots {
  /** The deployment's key-list signer, which also signs the approved list. */
  listSigner: P256PublicJwk;
  /** Opaque to this layer: whatever the verifier needs (cloud vTPM root, Intel root, node images). */
  hardware?: unknown;
}

export interface EvidenceVerifier {
  readonly name: string;
  verify(attestation: unknown, roots: TrustRoots): Promise<Measurements>;
}

export const APPROVED_LIST_SCHEMA = "airlock.approved.v1";
export const APPROVED_JWS_TYP = "airlock-approved+jwt";

export interface ApprovedPair {
  /** The GCE image name: for display only. */
  node_image: string;
  uki_digest: string;
  agent_manifest_digest: string;
}

export interface ApprovedList {
  schema: typeof APPROVED_LIST_SCHEMA;
  issued_at: string;
  pairs: ApprovedPair[];
}

export interface AttestationPolicy {
  roots: TrustRoots;
  /** Compact JWS (ES256 by `roots.listSigner`, typ airlock-approved+jwt) over an ApprovedList: the `jws` member of the well-known document. */
  approvedList: string;
  verifier: EvidenceVerifier;
  /** Production: true. A debug TD is refused. */
  requireNonDebug: boolean;
  /**
   * "verify" (default): every check below. "skip-poc": PoC ONLY. The hardware evidence, and everything that
   * depends on it (nonce, debug state, measured agent, approved image pair), is NOT checked; the bundle,
   * reply key and expiry still are, and only a sandbox bundle is accepted. The device-side TDX/vTPM verifier
   * replaces this in a later build; see the integration guide, package D.
   */
  hardwareCheck?: "verify" | "skip-poc";
  now?: () => number;
}

export type AttestationFailure =
  | "bundle" | "reply-key" | "fetch-key-expired" | "evidence" | "nonce-mismatch" | "debug-build" | "agent-mismatch" | "list-signature" | "image-not-approved";

export class AttestationError extends Error {
  override name = "AttestationError";
  constructor(readonly code: AttestationFailure, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

/** What the customer is shown before confirming. Nothing here is secret. */
export interface VerifiedAttestation {
  runId: string;
  environment: string;
  ukiDigest: string;
  /** The approved list's name for the image. */
  nodeImage: string;
  agentManifestDigest: string;
  platform: string | null;
  debug: boolean;
  /** The enclave's device key the AA is about to bind. */
  deviceKeyJkt: string;
  /** When the enclave's fetch key expires, ISO: the binding and the fetch must happen before. */
  fetchKeyExpiresAt: string;
  verifier: string;
  /** false when the PoC bypass was used: the hardware evidence was NOT checked. Treat absent as true (older records were verified). */
  hardwareVerified?: boolean;
  /** The evidence nonce the device recomputed and matched. */
  nonce: string;
}

export async function readApprovedList(jws: string, signer: P256PublicJwk): Promise<ApprovedList> {
  let list: ApprovedList;
  try {
    const { payload, protectedHeader } = await compactVerify(jws, await importJWK(signer as JWK, "ES256"), { algorithms: ["ES256"] });
    if (protectedHeader.typ !== APPROVED_JWS_TYP) throw new Error("typ");
    list = JSON.parse(fromUtf8(payload)) as ApprovedList;
  } catch {
    throw new AttestationError("list-signature");
  }
  if (list.schema !== APPROVED_LIST_SCHEMA || !Array.isArray(list.pairs)) throw new AttestationError("list-signature", "shape");
  return list;
}

/**
 * Verify `attestation` for `bundle` on behalf of the device whose reply key is `replyKey`.
 * Throws AttestationError with a code the UI can name; returns the summary to show the customer.
 */
export async function verifyAttestation(attestation: unknown, bundle: unknown, replyKey: OkpJwk, policy: AttestationPolicy): Promise<VerifiedAttestation> {
  if (!isSelfUseBundle(bundle)) throw new AttestationError("bundle");
  if (bundle.reply_key.x !== replyKey.x) throw new AttestationError("reply-key");
  const now = policy.now?.() ?? Date.now();
  const exp = Date.parse(bundle.fi_key_expiry);
  if (!(exp > now)) throw new AttestationError("fetch-key-expired");

  if (policy.hardwareCheck === "skip-poc") {
    // PoC bypass: sandbox only, and loudly labelled. Nothing below this line depends on the bundle being genuine.
    if (bundle.environment !== "sandbox") throw new AttestationError("evidence", "the PoC bypass accepts a sandbox bundle only");
    return {
      runId: bundle.run_id, environment: bundle.environment, ukiDigest: "not verified", nodeImage: "not verified", agentManifestDigest: bundle.manifest_digest,
      platform: "NOT VERIFIED (PoC bypass)", debug: false, deviceKeyJkt: bundle.device_key_jkt, fetchKeyExpiresAt: new Date(exp).toISOString(),
      verifier: "none: hardware evidence not checked (PoC bypass)", hardwareVerified: false, nonce: await bundleNonce(bundle),
    };
  }
  let m: Measurements;
  try {
    m = await policy.verifier.verify(attestation, policy.roots);
  } catch (e) {
    throw new AttestationError("evidence", e instanceof Error ? e.message : String(e));
  }
  if (m.nonce !== (await bundleNonce(bundle))) throw new AttestationError("nonce-mismatch");
  if (policy.requireNonDebug && m.debug) throw new AttestationError("debug-build");
  if (m.agentManifestDigest !== bundle.manifest_digest) throw new AttestationError("agent-mismatch");

  const list = await readApprovedList(policy.approvedList, policy.roots.listSigner);
  const pair = list.pairs.find((p) => p.uki_digest === m.ukiDigest && p.agent_manifest_digest === m.agentManifestDigest);
  if (!pair) throw new AttestationError("image-not-approved", `${m.ukiDigest} / ${m.agentManifestDigest}`);
  return {
    runId: bundle.run_id, environment: bundle.environment, ukiDigest: m.ukiDigest, nodeImage: pair.node_image, agentManifestDigest: m.agentManifestDigest,
    platform: m.platform ?? null, debug: m.debug, deviceKeyJkt: bundle.device_key_jkt, fetchKeyExpiresAt: new Date(exp).toISOString(), verifier: policy.verifier.name, nonce: m.nonce,
  };
}

/** Placeholder roots for a policy that skips the hardware check (PoC): never read when `hardwareCheck` is "skip-poc". */
export const pocPolicy = (now?: () => number): AttestationPolicy => ({
  roots: { listSigner: { kty: "EC", crv: "P-256", x: "", y: "" } }, approvedList: "", verifier: unavailableVerifier,
  requireNonDebug: false, hardwareCheck: "skip-poc", ...(now ? { now } : {}),
});

/** Stands in until a device-side TDX/vTPM verifier exists: refuses everything, by name. */
export const unavailableVerifier: EvidenceVerifier = {
  name: "no hardware verifier in this build",
  async verify() {
    throw new Error("vTPM/TDX evidence verification is not implemented in this reference; see the integration guide");
  },
};
