/**
 * Airlock's sealed envelope, as the Octic FIU guide specifies it for replies and parameters:
 * HPKE base mode (RFC 9180), DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20-Poly1305, no AAD,
 * `{ "suite", "enc", "ct" }` with `enc` and `ct` in unpadded base64url. HPKE's input is enc ‖ ct.
 *
 * A reply's info string is `airlock.reply.v1|<run id>|<manifest digest>`, so a reply sealed in a
 * run can only be opened for that run and that manifest; `airlock open` and this code agree on it.
 *
 * WebCrypto has no ChaCha20-Poly1305 and the HPKE library works on raw X25519 scalars, so the
 * device's X25519 private key is held as bytes in the app sandbox (see keys.ts for the limit).
 */
import { CipherSuite, HkdfSha256 } from "@hpke/core";
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";
import { DhkemX25519HkdfSha256 } from "@hpke/dhkem-x25519";
import { b64u, b64uDecode, utf8 } from "../lib/bytes";

export const AIRLOCK_SUITE = "HPKE-base/X25519-HKDF-SHA256/HKDF-SHA256/ChaCha20Poly1305";

export interface Envelope {
  suite: string;
  enc: string;
  ct: string;
}

export interface X25519KeyPair {
  kind: "x25519";
  priv: Uint8Array;
  pub: Uint8Array;
}

export const replyInfo = (runId: string, manifestDigest: string): string => `airlock.reply.v1|${runId}|${manifestDigest}`;

export class HpkeError extends Error {
  override name = "HpkeError";
}

const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Chacha20Poly1305() });
const ab = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;

export async function generateX25519(): Promise<X25519KeyPair> {
  const kp = await suite.kem.generateKeyPair();
  return { kind: "x25519", priv: new Uint8Array(await suite.kem.serializePrivateKey(kp.privateKey)), pub: new Uint8Array(await suite.kem.serializePublicKey(kp.publicKey)) };
}

export async function seal(recipientPub: Uint8Array, info: string, plaintext: Uint8Array): Promise<Envelope> {
  const recipientPublicKey = await suite.kem.deserializePublicKey(ab(recipientPub));
  const s = await suite.createSenderContext({ recipientPublicKey, info: ab(utf8(info)) });
  const ct = await s.seal(ab(plaintext));
  return { suite: AIRLOCK_SUITE, enc: b64u(new Uint8Array(s.enc)), ct: b64u(new Uint8Array(ct)) };
}

export async function open(key: X25519KeyPair, env: Envelope, info: string): Promise<Uint8Array> {
  if (env.suite !== AIRLOCK_SUITE || typeof env.enc !== "string" || typeof env.ct !== "string") throw new HpkeError("envelope");
  try {
    const recipientKey = await suite.kem.deserializePrivateKey(ab(key.priv));
    const r = await suite.createRecipientContext({ recipientKey, enc: ab(b64uDecode(env.enc)), info: ab(utf8(info)) });
    return new Uint8Array(await r.open(ab(b64uDecode(env.ct))));
  } catch {
    throw new HpkeError("open");
  }
}

export const isEnvelope = (x: unknown): x is Envelope =>
  !!x && typeof x === "object" && typeof (x as Envelope).suite === "string" && typeof (x as Envelope).enc === "string" && typeof (x as Envelope).ct === "string";
