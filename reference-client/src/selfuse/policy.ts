/** The attestation policy for the https attested path, from the configured trust material and the build's PoC switch. */
import { pocPolicy, unavailableVerifier, type AttestationPolicy } from "./evidence";

export function httpAttestedPolicy(cfg: { attestedTrust: string; attestedAllowDebug: boolean }, pocSkipHardware: boolean, now: () => number): AttestationPolicy {
  // PoC build: no hardware verification, so no trust material is needed. Sandbox bundles only (evidence.ts).
  if (pocSkipHardware) return pocPolicy(now);
  let trust: { listSigner?: unknown; approvedList?: unknown };
  try {
    trust = JSON.parse(cfg.attestedTrust);
  } catch {
    throw new Error("attested mode over https needs the trust material: JSON with listSigner (P-256 JWK) and approvedList (JWS)");
  }
  if (!trust.listSigner || typeof trust.approvedList !== "string") throw new Error("trust material: listSigner and approvedList are required");
  return { roots: { listSigner: trust.listSigner as AttestationPolicy["roots"]["listSigner"] }, approvedList: trust.approvedList, verifier: unavailableVerifier, requireNonDebug: !cfg.attestedAllowDebug, now };
}
