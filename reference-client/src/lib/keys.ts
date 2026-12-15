/**
 * Device keys. Three keys, three jobs, never shared:
 *
 *   holder   ECDSA P-256 — signs presentations; its did:key is the holder DID.
 *   reply    ECDH  P-256 — the key the enclave seals the insights to (`replyTo`) in the
 *            FIU-mediated modes, and the key the on-disk vault is sealed to.
 *   session  X25519      — the reply key of the attested self-use flow: committed to the
 *            enclave's key bundle at session start, and what Airlock's HPKE reply opens with.
 *
 * The P-256 pairs are generated NON-EXTRACTABLE and persisted as CryptoKey objects in
 * IndexedDB, so their private halves are never serialised by our code. The X25519 pair is
 * raw bytes: WebCrypto cannot do HPKE's ChaCha20-Poly1305, so the HPKE library needs the
 * scalar. It is stored in the same app-private IndexedDB.
 *
 * Limit, stated plainly: all three live in the app sandbox, not in hardware. Moving the
 * P-256 keys behind Android Keystore / StrongBox is a small native plugin; KeyStore below
 * is the seam. Whether Keystore can hold an X25519 agreement key is not verified.
 */
import { b64u, sha256, utf8 } from "./bytes";
import type { P256PublicJwk } from "./didkey";
import { generateX25519, type X25519KeyPair } from "../selfuse/hpke";

export type { X25519KeyPair };

export interface DeviceKeys {
  holder: CryptoKeyPair;
  reply: CryptoKeyPair;
  session: X25519KeyPair;
}

export type StoredKey = CryptoKeyPair | X25519KeyPair;

export interface KeyStore {
  get(name: string): Promise<StoredKey | undefined>;
  put(name: string, pair: StoredKey): Promise<void>;
  clear(): Promise<void>;
}

const isPair = (k: StoredKey | undefined): k is CryptoKeyPair => !!k && "privateKey" in k && "publicKey" in k;
const isX25519 = (k: StoredKey | undefined): k is X25519KeyPair => !!k && (k as X25519KeyPair).kind === "x25519" && (k as X25519KeyPair).priv instanceof Uint8Array;

export function memoryKeyStore(): KeyStore {
  const m = new Map<string, StoredKey>();
  return {
    get: async (n) => m.get(n),
    put: async (n, p) => void m.set(n, p),
    clear: async () => m.clear(),
  };
}

export function indexedDbKeyStore(dbName = "pfm-device"): KeyStore {
  const open = (): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => req.result.createObjectStore("keys");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  const run = async <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const req = f(db.transaction("keys", mode).objectStore("keys"));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };
  return {
    get: (n) => run("readonly", (s) => s.get(n) as IDBRequest<StoredKey | undefined>),
    put: async (n, p) => void (await run("readwrite", (s) => s.put(p, n))),
    clear: async () => void (await run("readwrite", (s) => s.clear())),
  };
}

export async function loadOrCreateDeviceKeys(store: KeyStore): Promise<DeviceKeys> {
  let holder = await store.get("holder");
  if (!isPair(holder)) {
    holder = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    await store.put("holder", holder);
  }
  let reply = await store.get("reply");
  if (!isPair(reply)) {
    reply = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    await store.put("reply", reply);
  }
  let session = await store.get("session");
  if (!isX25519(session)) {
    session = await generateX25519();
    await store.put("session", session);
  }
  return { holder, reply, session };
}

/** Public half only — `d` can never be present on a non-extractable pair's public key. */
export async function publicJwk(key: CryptoKey): Promise<P256PublicJwk> {
  const j = await crypto.subtle.exportKey("jwk", key);
  return { kty: "EC", crv: "P-256", x: j.x!, y: j.y! };
}

/** RFC 7638 thumbprint — the `kid` the enclave puts in the JWE header. */
export async function thumbprint(jwk: P256PublicJwk): Promise<string> {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return b64u(await sha256(utf8(canonical)));
}
