/**
 * The session bundle of an Airlock `self_use` run (Octic ADR 0041, plan 066 Part 2): what the enclave
 * builds in memory when the run starts, and what the hardware evidence is taken over. Its nonce is
 * SHA-256 of the bundle in RFC 8785 (JCS) form, lowercase hex, so the device can recompute it and know
 * the evidence speaks for exactly these keys. Airlock's fixture is `contract/fixtures/exchange/bundle-self-use.json`
 * (copied to tests/fixtures/); this code reproduces its canonical form and nonce byte for byte.
 *
 *   run_id          the Airlock run (32 hex)
 *   manifest_digest the approved agent version that will run
 *   fi_dh_key       the ReBIT fetch key the enclave made, X25519, with its KeyMaterial nonce and expiry
 *   device_key_jkt  RFC 7638 thumbprint of the enclave's P-256 device key, which the AA binds for one access
 *   reply_key       the device's X25519 public key, committed at run start: the only key the reply is sealed to
 *
 * A bundle with some but not all of the four self-use fields is refused.
 */
import { b64Decode, sha256 } from "../lib/bytes";
import { canonicalBytes } from "../lib/jcs";

export const BUNDLE_SCHEMA = "airlock.attestation.v1";

export interface OkpJwk {
  kty: "OKP";
  crv: string;
  /** base64url, unpadded, 32 bytes. */
  x: string;
}

export interface SelfUseBundle {
  "airlock.bundle": typeof BUNDLE_SCHEMA;
  run_id: string;
  manifest_digest: string;
  environment: string;
  enc_key: OkpJwk;
  sig_key: OkpJwk;
  fi_dh_key: OkpJwk;
  /** Standard base64, 32 bytes: the ReBIT KeyMaterial Nonce. */
  fi_key_nonce: string;
  /** RFC 3339. */
  fi_key_expiry: string;
  device_key_jkt: string;
  reply_key: OkpJwk;
}

const isRec = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const isOkp = (x: unknown, crv: string): x is OkpJwk => isRec(x) && x["kty"] === "OKP" && x["crv"] === crv && typeof x["x"] === "string" && /^[A-Za-z0-9_-]{43}$/.test(x["x"]);
const nonce32 = (x: unknown): boolean => {
  try {
    return typeof x === "string" && b64Decode(x).length === 32;
  } catch {
    return false;
  }
};

export const isSelfUseBundle = (x: unknown): x is SelfUseBundle =>
  isRec(x) && x["airlock.bundle"] === BUNDLE_SCHEMA && /^[0-9a-f]{32}$/.test(String(x["run_id"])) && /^sha256:[0-9a-f]{64}$/.test(String(x["manifest_digest"])) &&
  (x["environment"] === "sandbox" || x["environment"] === "production") &&
  isOkp(x["enc_key"], "X25519") && isOkp(x["sig_key"], "Ed25519") && isOkp(x["fi_dh_key"], "X25519") &&
  nonce32(x["fi_key_nonce"]) && typeof x["fi_key_expiry"] === "string" && Number.isFinite(Date.parse(x["fi_key_expiry"])) &&
  typeof x["device_key_jkt"] === "string" && /^[A-Za-z0-9_-]{43}$/.test(x["device_key_jkt"]) && isOkp(x["reply_key"], "X25519");

const hex = (b: Uint8Array) => [...b].map((v) => v.toString(16).padStart(2, "0")).join("");

/** The evidence nonce: hex(SHA-256(JCS(bundle))), lowercase, over the bundle exactly as received. */
export async function bundleNonce(bundle: unknown): Promise<string> {
  return hex(await sha256(canonicalBytes(bundle)));
}
