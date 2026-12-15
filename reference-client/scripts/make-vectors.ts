/**
 * Writes the conformance vectors in ../vectors/ from this reference. Every key in them is a throwaway
 * generated here; every value is synthetic. Re-run with `bun scripts/make-vectors.ts`. A Kotlin port
 * is conformant when it reaches the `expect` of each vector from its `input` alone.
 */
import { mkdirSync, writeFileSync, copyFileSync } from "node:fs";
import { checkBinding, createMockAttested, MOCK_AGENT_DIGEST, MOCK_UKI_DIGEST } from "../src/mock/attestedEnclave";
import { generateX25519, open, replyInfo, seal, AIRLOCK_SUITE } from "../src/selfuse/hpke";
import { AttestationError, readApprovedList, verifyAttestation } from "../src/selfuse/evidence";
import { bundleNonce } from "../src/selfuse/bundle";
import { canonicalize } from "../src/lib/jcs";
import { b64u, utf8 } from "../src/lib/bytes";
import airlockBundle from "../tests/fixtures/bundle-self-use.json";

const out = new URL("../vectors/", import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const write = (name: string, v: unknown) => writeFileSync(out + name, JSON.stringify(v, null, 2) + "\n");
const NOW = Date.parse("2026-09-22T10:00:00Z");

// 1. Bundle canonical form and nonce: Airlock's own fixture.
write("01-bundle-nonce.json", {
  about: "Canonicalise the bundle per RFC 8785 (JCS) and take lowercase hex SHA-256: must equal `nonce`. Airlock's contract/fixtures/exchange/bundle-self-use.json.",
  input: { bundle: JSON.parse(airlockBundle.canonical) },
  expect: { canonical: airlockBundle.canonical, nonce: airlockBundle.nonce },
});

// 2. A whole verified session, and the ways it must be refused.
const replyKp = await generateX25519();
const replyJwk = { kty: "OKP" as const, crv: "X25519", x: b64u(replyKp.pub) };
async function session(tamper?: Parameters<typeof createMockAttested>[0] extends infer O ? (O extends { tamper?: infer T } ? T : never) : never) {
  const m = await createMockAttested({ now: () => NOW, ...(tamper ? { tamper } : {}) });
  const offer = await m.enclave.openSession({ replyKey: replyJwk });
  return { m, offer };
}
const ok = await session();
const verified = await verifyAttestation(ok.offer.attestation, ok.offer.bundle, replyJwk, ok.m.policy);
const nonce = await bundleNonce(ok.offer.bundle);
const trust = { listSigner: ok.m.policy.roots.listSigner, hardwareRoot: ok.m.policy.roots.hardware, approvedList: ok.m.policy.approvedList };
write("02-session-verified.json", {
  about: "A session that must verify. The hardware evidence here is the MOCK's (an ES256 JWS over the measurements by `hardwareRoot`); a real verifier replaces only step `hardware`. `now` is the clock the checks use.",
  input: { now: new Date(NOW).toISOString(), deviceReplyKey: replyJwk, bundle: ok.offer.bundle, attestation: ok.offer.attestation, trust, policy: { requireNonDebug: true } },
  expect: { verified: true, nonce, summary: { runId: verified.runId, environment: verified.environment, ukiDigest: verified.ukiDigest, nodeImage: verified.nodeImage, agentManifestDigest: verified.agentManifestDigest, deviceKeyJkt: verified.deviceKeyJkt, fetchKeyExpiresAt: verified.fetchKeyExpiresAt, debug: verified.debug } },
});

const cases: Array<{ name: string; tamper: any; expectFailure: string; note: string }> = [
  { name: "relay substituted its own reply key", tamper: { replyKey: { kty: "OKP", crv: "X25519", x: b64u((await generateX25519()).pub) } }, expectFailure: "reply-key", note: "bundle.reply_key is not the device's" },
  { name: "evidence nonce is over another bundle", tamper: { nonce: "00".repeat(32) }, expectFailure: "nonce-mismatch", note: "evidence nonce != hex(SHA-256(JCS(bundle)))" },
  { name: "debug TD in production policy", tamper: { debug: true }, expectFailure: "debug-build", note: "requireNonDebug is true" },
  { name: "measured agent differs from the bundle's", tamper: { measuredAgent: "sha256:" + "ee".repeat(32) }, expectFailure: "agent-mismatch", note: "measurements.agentManifestDigest != bundle.manifest_digest" },
  { name: "measured UKI not on the approved list", tamper: { ukiDigest: "sha256:" + "bb".repeat(32) }, expectFailure: "image-not-approved", note: "(uki, agent) pair absent from the signed list" },
  { name: "fetch key already expired", tamper: { fetchKeyExpired: true }, expectFailure: "fetch-key-expired", note: "bundle.fi_key_expiry <= now" },
  { name: "bundle with some but not all self-use fields", tamper: { dropDeviceKey: true }, expectFailure: "bundle", note: "device_key_jkt missing" },
];
const negatives = [];
for (const c of cases) {
  const s = await session(c.tamper);
  let got = "none";
  try { await verifyAttestation(s.offer.attestation, s.offer.bundle, replyJwk, s.m.policy); } catch (e) { got = e instanceof AttestationError ? e.code : String(e); }
  if (got !== c.expectFailure) throw new Error(`${c.name}: reference gave ${got}, expected ${c.expectFailure}`);
  negatives.push({ name: c.name, note: c.note, input: { now: new Date(NOW).toISOString(), deviceReplyKey: replyJwk, bundle: s.offer.bundle, attestation: s.offer.attestation, trust: { listSigner: s.m.policy.roots.listSigner, hardwareRoot: s.m.policy.roots.hardware, approvedList: s.m.policy.approvedList }, policy: { requireNonDebug: true } }, expect: { failure: got } });
}
write("03-session-refused.json", { about: "Each case must be refused with exactly this failure name, before anything is requested from the AA. Checks run in the guide's order; these cases each trip one check.", cases: negatives });

// 3. Approved list.
const list = await readApprovedList(ok.m.policy.approvedList, ok.m.policy.roots.listSigner);
const other = await createMockAttested({ now: () => NOW });
let wrongSigner = "none";
try { await readApprovedList(ok.m.policy.approvedList, other.policy.roots.listSigner); } catch (e) { wrongSigner = e instanceof AttestationError ? e.code : String(e); }
write("04-approved-list.json", {
  about: "Compact JWS, ES256, header typ `airlock-approved+jwt`, verified under the key-list signer. Match the measured (UKI digest, agent digest) pair; node_image is for display.",
  input: { listSigner: ok.m.policy.roots.listSigner, jws: ok.m.policy.approvedList },
  expect: { schema: list.schema, pairs: list.pairs },
  negative: { name: "list signed by a different key", input: { listSigner: other.policy.roots.listSigner, jws: ok.m.policy.approvedList }, expect: { failure: wrongSigner } },
});

// 4. Binding (Airlock's stand-in format; Saafe's AA issues it, the enclave checks it).
const iat = Math.floor(NOW / 1000);
const claims = { cnf: { jkt: ok.offer.bundle.device_key_jkt }, consent_id: "SYNTHETIC-CONSENT-SELFUSE-0001", run_id: ok.offer.bundle.run_id, iat, exp: iat + 300 };
const goodBinding = await ok.m.mintBinding(claims);
const bnegs = [
  { name: "signed by another key", binding: await ok.m.mintBinding(claims, { foreignKey: true }), expect: { reason: "binding_signature" } },
  { name: "wrong typ", binding: await ok.m.mintBinding(claims, { typ: "JWT" }), expect: { reason: "binding_malformed" } },
  { name: "another run", binding: await ok.m.mintBinding({ ...claims, run_id: "0".repeat(32) }), expect: { reason: "binding_run" } },
  { name: "another device key", binding: await ok.m.mintBinding({ ...claims, cnf: { jkt: "A".repeat(43) } }), expect: { reason: "binding_key" } },
  { name: "no consent id", binding: await ok.m.mintBinding({ ...claims, consent_id: "" }), expect: { reason: "binding_consent" } },
  { name: "expired", binding: await ok.m.mintBinding({ ...claims, iat: iat - 600, exp: iat - 300 }), expect: { reason: "binding_expired" } },
  { name: "lives longer than 300 s", binding: await ok.m.mintBinding({ ...claims, exp: iat + 301 }), expect: { reason: "binding_expired" } },
];
for (const n of bnegs) {
  const r = await checkBinding(n.binding, ok.m.bindingKey, claims.cnf.jkt, claims.run_id, NOW);
  if (!("reason" in r) || r.reason !== n.expect.reason) throw new Error(`binding ${n.name}: reference gave ${JSON.stringify(r).slice(0, 80)}`);
}
if (!("claims" in await checkBinding(goodBinding, ok.m.bindingKey, claims.cnf.jkt, claims.run_id, NOW))) throw new Error("good binding refused");
write("05-binding.json", {
  about: "ES256 JWS, header typ `airlock-binding+jwt`, signed by the AA's binding key (`selfUseBindingKey` in the agent manifest). exp - iat <= 300 s. The enclave refuses with the reason shown. Reference order (`checkBinding`): signature, typ, run, device key, consent id, lifetime; the first failing check names the reason.",
  input: { bindingKey: ok.m.bindingKey, now: new Date(NOW).toISOString(), wantRunId: claims.run_id, wantDeviceKeyJkt: claims.cnf.jkt, binding: goodBinding },
  expect: { valid: true, claims },
  negatives: bnegs,
});

// 5. Reply envelope (HPKE base, X25519 / HKDF-SHA256 / ChaCha20-Poly1305, no AAD).
const runId = ok.offer.bundle.run_id, digest = ok.offer.bundle.manifest_digest;
const plaintext = JSON.stringify({ transactions: [{ date: "2026-09-01", amount: -450.5, narration: "SYNTHETIC UPI XXXXXXXX", category: "FOOD" }], summary: { total_income: 0, total_spend: 450.5, net_cashflow: -450.5, top_categories: [{ category: "FOOD", amount: 450.5 }] } });
const env = await seal(replyKp.pub, replyInfo(runId, digest), utf8(plaintext));
let wrongRun = "opened", wrongDigest = "opened";
try { await open(replyKp, env, replyInfo("f".repeat(32), digest)); } catch { wrongRun = "refused"; }
try { await open(replyKp, env, replyInfo(runId, "sha256:" + "ab".repeat(32))); } catch { wrongDigest = "refused"; }
if (wrongRun !== "refused" || wrongDigest !== "refused") throw new Error("reference opened an envelope for the wrong run/agent");
write("06-reply-envelope.json", {
  about: "Open with the device's X25519 private key (raw 32 bytes, base64url) and info = `airlock.reply.v1|<run_id>|<manifest_digest>`. HPKE input is enc || ct (both base64url). The key below is a throwaway generated for this vector.",
  suite: AIRLOCK_SUITE,
  input: { devicePrivateKeyRaw: b64u(replyKp.priv), devicePublicKeyRaw: b64u(replyKp.pub), runId, manifestDigest: digest, info: replyInfo(runId, digest), envelope: env },
  expect: { plaintext },
  negatives: [
    { name: "info names another run", info: replyInfo("f".repeat(32), digest), expect: "refused: the envelope must not open" },
    { name: "info names another agent digest", info: replyInfo(runId, "sha256:" + "ab".repeat(32)), expect: "refused: the envelope must not open" },
  ],
});

// 6. PoC bypass of the hardware evidence check (sandbox only). A later build replaces it with the verifier.
{
  const poc = { ...ok.m.policy, hardwareCheck: "skip-poc" as const };
  const pocOk = await verifyAttestation({ mode: "any", token: "not checked" }, ok.offer.bundle, replyJwk, poc);
  const prodBundle = { ...ok.offer.bundle, environment: "production" };
  const wrong = await session({ replyKey: { kty: "OKP", crv: "X25519", x: b64u((await generateX25519()).pub) } });
  const expired = await session({ fetchKeyExpired: true });
  const dropped = await session({ dropDeviceKey: true });
  const run = async (bundle: unknown, key = replyJwk, pol = poc) => { try { await verifyAttestation({ mode: "any", token: "not checked" }, bundle, key, pol); return "none"; } catch (e) { return e instanceof AttestationError ? e.code : String(e); } };
  const mk = (name: string, bundle: unknown, expectFailure: string, pol = poc) => ({ name, input: { now: new Date(NOW).toISOString(), deviceReplyKey: replyJwk, bundle, attestation: { mode: "any", token: "not checked" }, policy: { hardwareCheck: "skip-poc" } }, expect: { failure: expectFailure }, _pol: pol });
  const negs = [
    mk("another reply key in the bundle", wrong.offer.bundle, "reply-key", wrong.m.policy as any),
    mk("fetch key expired", expired.offer.bundle, "fetch-key-expired", { ...expired.m.policy, hardwareCheck: "skip-poc" } as any),
    mk("some but not all self-use fields", dropped.offer.bundle, "bundle", { ...dropped.m.policy, hardwareCheck: "skip-poc" } as any),
    mk("production bundle", prodBundle, "evidence"),
  ];
  const outNegs = [];
  for (const n of negs) {
    const pol = { ...(n._pol as typeof poc), hardwareCheck: "skip-poc" as const, now: () => NOW };
    const got = await run(n.input.bundle, replyJwk, pol);
    if (got !== n.expect.failure) throw new Error(`poc ${n.name}: reference gave ${got}`);
    const { _pol, ...rest } = n; outNegs.push(rest);
  }
  write("07-poc-hardware-bypass.json", {
    about: "PoC ONLY, sandbox only. With hardwareCheck = skip-poc the hardware evidence and everything that depends on it (nonce, debug, measured agent, approved image pair) are NOT checked; the attestation is ignored here. The device still checks: bundle form, reply key, fetch-key expiry, and that environment is `sandbox`. The result must be marked hardwareVerified=false and shown to the customer as NOT VERIFIED. The AA still verifies the attestation before it binds (guide 4.2). Replace with vectors 02 to 04 when the verifier ships.",
    input: { now: new Date(NOW).toISOString(), deviceReplyKey: replyJwk, bundle: ok.offer.bundle, attestation: { mode: "any", token: "not checked" }, policy: { hardwareCheck: "skip-poc" } },
    expect: { hardwareVerified: pocOk.hardwareVerified, runId: pocOk.runId, environment: pocOk.environment, agentManifestDigest: pocOk.agentManifestDigest, deviceKeyJkt: pocOk.deviceKeyJkt, nonce: pocOk.nonce, platform: pocOk.platform, ukiDigest: pocOk.ukiDigest },
    negatives: outNegs,
  });
}

copyFileSync(new URL("../tests/fixtures/bundle-self-use.json", import.meta.url).pathname, out + "airlock-bundle-self-use.fixture.json");
console.log("vectors written:", out, "| agent", MOCK_AGENT_DIGEST.slice(0, 14), "uki", MOCK_UKI_DIGEST.slice(0, 14));
