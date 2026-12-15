/**
 * Attested self-use: the app's half of an Airlock `self_use` run (Octic ADR 0041, plan 066 Part 2) against
 * the in-process mock. What these prove: the app reproduces Airlock's bundle nonce byte for byte, verifies
 * the attestation over the bundle before it asks for anything, asks nothing when refused or declined,
 * refuses a bundle that does not carry its own reply key, hands the AA the verified bundle to bind, and
 * opens only an Airlock envelope sealed to its session key for that run and agent. What they do not prove:
 * anything about a real enclave, a TDX or vTPM quote, an AA's binding or a FIP's encryption.
 */
import { describe, expect, test } from "bun:test";
import { loadOrCreateDeviceKeys, memoryKeyStore } from "../src/lib/keys";
import { memoryKV } from "../src/lib/storage";
import { createMockAttested, MAX_BINDING_LIFE_S, MOCK_AGENT_DIGEST, MOCK_CONSENT_ID, MOCK_NODE_IMAGE, MOCK_UKI_DIGEST, type BindingClaims } from "../src/mock/attestedEnclave";
import { EnclaveRefusal } from "../src/mock/enclave";
import { bundleNonce, isSelfUseBundle } from "../src/selfuse/bundle";
import { APPROVED_LIST_SCHEMA, AttestationError } from "../src/selfuse/evidence";
import { AIRLOCK_SUITE, open, replyInfo } from "../src/selfuse/hpke";
import { DeclinedError, ReplyError, runAttestedSelfUse, sessionReplyKey, type EnclaveClient, type SelfUseAa } from "../src/selfuse/attested";
import { normaliseAnswer } from "../src/selfuse/answer";
import { canonicalize } from "../src/lib/jcs";
import { createStore } from "../src/state/store";
import { initialState, reduce, type Action, type AppState } from "../src/state/app";
import { createController } from "../src/state/controller";
import { DEFAULTS } from "../src/state/config";
import { SELF_USE_DATA_LIFE_MS, type SelfUseRecord } from "../src/state/selfUse";
import { b64u, utf8 } from "../src/lib/bytes";
import { CompactSign, generateKeyPair } from "jose";
import golden from "../src/mock/fixtures/insights-customer-test-001.json";
import records from "../src/mock/fixtures/records-customer-test-001.json";
import airlockBundle from "./fixtures/bundle-self-use.json";

const ALL = records as SelfUseRecord[];
const T0 = Date.parse("2026-09-22T10:00:00Z");

async function rig(opts: Parameters<typeof createMockAttested>[0] = {}) {
  const keys = await loadOrCreateDeviceKeys(memoryKeyStore());
  const m = await createMockAttested({ now: () => T0, ...opts });
  const log: string[] = [];
  const run = (over: Partial<Parameters<typeof runAttestedSelfUse>[0]> = {}) =>
    runAttestedSelfUse({ keys, enclave: m.enclave, aa: m.aa, policy: m.policy, confirm: async () => true, now: () => T0, ...over }, (l) => log.push(l));
  return { keys, m, log, run };
}

/** Wrap the AA to record what the app asked of it. */
function spyAa(aa: SelfUseAa) {
  const consents: string[] = [];
  const binds: Array<Parameters<SelfUseAa["bind"]>[0]> = [];
  const spied: SelfUseAa = {
    name: aa.name,
    async createConsent(p, s) { consents.push(p); return aa.createConsent(p, s); },
    async bind(req, s) { binds.push(req); return aa.bind(req, s); },
  };
  return { spied, consents, binds };
}

describe("Airlock's bundle, byte for byte", () => {
  test("the fixture's canonical form and nonce are reproduced (contract/fixtures/exchange/bundle-self-use.json)", async () => {
    const bundle = JSON.parse(airlockBundle.canonical);
    expect(isSelfUseBundle(bundle)).toBe(true);
    expect(canonicalize(bundle)).toBe(airlockBundle.canonical);
    expect(await bundleNonce(bundle)).toBe(airlockBundle.nonce);
    // member order does not matter; any edit does
    expect(await bundleNonce(Object.fromEntries(Object.entries(bundle).reverse()))).toBe(airlockBundle.nonce);
    expect(await bundleNonce({ ...bundle, run_id: "f" + bundle.run_id.slice(1) })).not.toBe(airlockBundle.nonce);
  });

  test("a bundle with some but not all of the self-use fields, or a P-256 reply key, is not a self-use bundle", () => {
    const bundle = JSON.parse(airlockBundle.canonical);
    for (const k of ["fi_key_nonce", "fi_key_expiry", "device_key_jkt", "reply_key"]) {
      const partial = { ...bundle };
      delete partial[k];
      expect(isSelfUseBundle(partial)).toBe(false);
    }
    expect(isSelfUseBundle({ ...bundle, reply_key: { kty: "EC", crv: "P-256", x: bundle.reply_key.x } })).toBe(false);
    expect(isSelfUseBundle({ ...bundle, fi_key_nonce: "AAAA" })).toBe(false);
  });
});

describe("one attested access", () => {
  test("verifies, confirms, consents, binds, hands in, opens: the result equals the on-device derivation", async () => {
    const r = await rig();
    const aa = spyAa(r.m.aa);
    const res = await r.run({ aa: aa.spied });
    expect(res.verified.agentManifestDigest).toBe(MOCK_AGENT_DIGEST);
    expect(res.verified.ukiDigest).toBe(MOCK_UKI_DIGEST);
    expect(res.verified.nodeImage).toBe(MOCK_NODE_IMAGE);
    expect(res.verified.debug).toBe(false);
    expect(res.consentId).toBe(MOCK_CONSENT_ID);
    expect(JSON.parse(JSON.stringify(res.insights.totals))).toEqual(golden.totals);
    expect(JSON.parse(JSON.stringify(res.insights.outflowsByCategory))).toEqual(golden.outflowsByCategory);
    expect(res.insights.recordsIn).toBe(91);
    // Self-use consent, then a binding for the very bundle the device verified.
    expect(aa.consents).toEqual(["102"]);
    expect(aa.binds).toHaveLength(1);
    expect(aa.binds[0]!.consentId).toBe(MOCK_CONSENT_ID);
    expect(aa.binds[0]!.bundle.run_id).toBe(res.verified.runId);
    expect(aa.binds[0]!.bundle.device_key_jkt).toBe(res.verified.deviceKeyJkt);
    expect(aa.binds[0]!.bundle.reply_key).toEqual(sessionReplyKey(r.keys));
    // The enclave fetched as the bound device; the app made no FI request.
    expect(r.m.aaFetches()).toBe(1);
    // The reply is Airlock's envelope, sealed to this device's session key for this run and agent.
    expect(res.sealed.suite).toBe(AIRLOCK_SUITE);
    await expect(open(r.keys.session, res.sealed, replyInfo(res.verified.runId, "sha256:" + "ff".repeat(32)))).rejects.toThrow();
    const receipts = res.accessRecord?.receipts.map((x) => x.type) ?? [];
    expect(receipts).toContain("binding.verified");
    expect(receipts).toContain("data.deleted");
    expect(res.accessRecord?.consentId).toBe(MOCK_CONSENT_ID);
    expect(JSON.stringify(res.accessRecord)).not.toContain("SCHOOL");
    expect(r.m.keysHeld()).toBe(0);
    expect(r.log.some((l) => l.startsWith("evidence verified on this device"))).toBe(true);
  });

  test("the reply key goes out as the JWK Airlock's start run takes", async () => {
    const keys = await loadOrCreateDeviceKeys(memoryKeyStore());
    const k = sessionReplyKey(keys);
    expect(k).toEqual({ kty: "OKP", crv: "X25519", x: b64u(keys.session.pub) });
    expect(k.x).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test("the agent's own answer shape (pfm_agent v3) is rendered too", async () => {
    const r = await rig({ answerShape: "agent" });
    const res = await r.run();
    expect(res.insights.schema).toBe("urn:octic:pfm-agent-answer:1");
    expect(res.insights.recordsIn).toBe(91);
    expect(res.insights.totals.spend).toBeGreaterThan(0);
    expect((res.raw as { summary: { total_spend: number } }).summary.total_spend).toBe(res.insights.totals.spend);
    expect(res.insights.outflowsByCategory[0]!.total).toBeGreaterThanOrEqual(res.insights.outflowsByCategory[1]!.total);
  });

  test("an answer in neither shape is refused as a shape error", () => {
    expect(() => normaliseAnswer({ hello: 1 })).toThrow();
  });

  test("the customer declines: no consent and no binding is requested", async () => {
    const r = await rig();
    const aa = spyAa(r.m.aa);
    await expect(r.run({ aa: aa.spied, confirm: async () => false })).rejects.toBeInstanceOf(DeclinedError);
    expect(aa.consents).toHaveLength(0);
    expect(aa.binds).toHaveLength(0);
    expect(r.m.keysHeld()).toBe(1); // the enclave made keys the app never used; a real run times out
  });

  test("the verified summary shown at confirm names the run, image, debug state and the device key to authorise", async () => {
    const r = await rig();
    let shown: unknown;
    await r.run({ confirm: async (v) => { shown = v; return true; } });
    expect(shown).toMatchObject({ ukiDigest: MOCK_UKI_DIGEST, nodeImage: MOCK_NODE_IMAGE, agentManifestDigest: MOCK_AGENT_DIGEST, debug: false, environment: "sandbox", platform: "mock TDX (not hardware)" });
    expect((shown as { runId: string }).runId).toMatch(/^[0-9a-f]{32}$/);
    expect((shown as { deviceKeyJkt: string }).deviceKeyJkt).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("evidence is checked before anything is asked", () => {
  const refused = async (opts: Parameters<typeof createMockAttested>[0], policyOver: Partial<Awaited<ReturnType<typeof createMockAttested>>["policy"]> = {}) => {
    const r = await rig(opts);
    const aa = spyAa(r.m.aa);
    let confirmed = false;
    const err = await r.run({ aa: aa.spied, policy: { ...r.m.policy, ...policyOver }, confirm: async () => { confirmed = true; return true; } }).catch((e) => e);
    expect(err).toBeInstanceOf(AttestationError);
    expect(confirmed).toBe(false);
    expect(aa.consents).toHaveLength(0);
    expect(aa.binds).toHaveLength(0);
    return (err as AttestationError).code;
  };
  test("a bundle missing a self-use field", async () => expect(await refused({ tamper: { dropDeviceKey: true } })).toBe("bundle"));
  test("the bundle does not carry this device's reply key (a relay substituted its own)", async () => expect(await refused({ tamper: { replyKey: { kty: "OKP", crv: "X25519", x: b64u(new Uint8Array(32)) } } })).toBe("reply-key"));
  test("the evidence nonce is not over the bundle offered", async () => expect(await refused({ tamper: { nonce: "not-the-bundle" } })).toBe("nonce-mismatch"));
  test("a debug TD is refused when policy requires production", async () => expect(await refused({ tamper: { debug: true } })).toBe("debug-build"));
  test("a debug TD is accepted only when policy allows it (sandbox)", async () => {
    const r = await rig({ tamper: { debug: true } });
    const res = await r.run({ policy: { ...r.m.policy, requireNonDebug: false } });
    expect(res.verified.debug).toBe(true);
  });
  test("the measured UKI is not on the signed approved list", async () => expect(await refused({ tamper: { ukiDigest: "sha256:" + "ee".repeat(32) } })).toBe("image-not-approved"));
  test("the measured agent is not the one in the bundle", async () => expect(await refused({ tamper: { measuredAgent: "sha256:" + "dd".repeat(32) } })).toBe("agent-mismatch"));
  test("the fetch key in the bundle has expired", async () => expect(await refused({ tamper: { fetchKeyExpired: true } })).toBe("fetch-key-expired"));
  test("evidence signed by a root the policy does not trust", async () => {
    const other = await rig();
    expect(await refused({}, { roots: { ...other.m.policy.roots } })).toBe("evidence");
  });
  test("an approved list signed by the wrong key", async () => {
    const other = await rig();
    expect(await refused({}, { approvedList: other.m.policy.approvedList })).toBe("list-signature");
  });
  test("an approved list under the right key but another typ (a key list read as an approved list)", async () => {
    const r = await rig();
    const k = await generateKeyPair("ES256", { extractable: true });
    const { exportJWK } = await import("jose");
    const j = await exportJWK(k.publicKey);
    const payload = { schema: APPROVED_LIST_SCHEMA, issued_at: "2026-09-22T10:00:00Z", pairs: [{ node_image: MOCK_NODE_IMAGE, uki_digest: MOCK_UKI_DIGEST, agent_manifest_digest: MOCK_AGENT_DIGEST }] };
    const jws = await new CompactSign(utf8(JSON.stringify(payload))).setProtectedHeader({ alg: "ES256", typ: "airlock-keys+jwt" }).sign(k.privateKey);
    const err = await r.run({ policy: { ...r.m.policy, approvedList: jws, roots: { ...r.m.policy.roots, listSigner: { kty: "EC", crv: "P-256", x: j.x!, y: j.y! } } } }).catch((e) => e);
    expect((err as AttestationError).code).toBe("list-signature");
  });
});

describe("the enclave's own checks (mock, as Airlock), seen from the app", () => {
  /** Hand in `binding(claims)` instead of the AA's. */
  async function withBinding(edit: (c: BindingClaims) => BindingClaims, o?: { foreignKey?: boolean; typ?: string }) {
    const r = await rig();
    const aa: SelfUseAa = { ...r.m.aa, async bind(req) {
      const iat = Math.floor(T0 / 1000);
      return r.m.mintBinding(edit({ cnf: { jkt: req.bundle.device_key_jkt }, consent_id: req.consentId, run_id: req.bundle.run_id, iat, exp: iat + 240 }), o);
    } };
    const err = await r.run({ aa }).catch((e) => e);
    expect(r.m.aaFetches()).toBe(0); // nothing is fetched under a refused binding
    expect(r.m.keysHeld()).toBe(0);
    return (err as EnclaveRefusal).errorType;
  }
  test("a binding signed by another key", async () => expect(await withBinding((c) => c, { foreignKey: true })).toBe("binding_signature"));
  test("a binding with another typ", async () => expect(await withBinding((c) => c, { typ: "JWT" })).toBe("binding_malformed"));
  test("a binding for another run", async () => expect(await withBinding((c) => ({ ...c, run_id: "0".repeat(32) }))).toBe("binding_run"));
  test("a binding for another device key", async () => expect(await withBinding((c) => ({ ...c, cnf: { jkt: "A".repeat(43) } }))).toBe("binding_key"));
  test("an expired binding", async () => expect(await withBinding((c) => ({ ...c, exp: c.iat - 1 }))).toBe("binding_expired"));
  test("a binding that lives longer than five minutes", async () => expect(await withBinding((c) => ({ ...c, exp: c.iat + MAX_BINDING_LIFE_S + 1 }))).toBe("binding_expired"));
  test("a binding naming no consent", async () => expect(await withBinding((c) => ({ ...c, consent_id: "" }))).toBe("binding_consent"));

  test("a consent with another purpose is refused after the fetch; nothing is decrypted", async () => {
    const r = await rig({ purposeCode: "103" });
    const err = await r.run().catch((e) => e);
    expect((err as EnclaveRefusal).errorType).toBe("consent_purpose_not_permitted");
    expect(r.m.keysHeld()).toBe(0);
  });

  test("a consent keeping data longer than 7 days is refused", async () => {
    const r = await rig({ dataLifeDays: 8 });
    expect(((await r.run().catch((e) => e)) as EnclaveRefusal).errorType).toBe("consent_data_life_exceeded");
  });

  test("a second hand-in for the run is refused", async () => {
    const r = await rig();
    let captured: { sessionId: string; req: Parameters<EnclaveClient["handIn"]>[1] } | undefined;
    const spy: EnclaveClient = { ...r.m.enclave, name: "spy", async handIn(id, req, s) { captured = { sessionId: id, req }; return r.m.enclave.handIn(id, req, s); } };
    await r.run({ enclave: spy });
    const err = await r.m.enclave.handIn(captured!.sessionId, captured!.req).catch((e) => e);
    expect((err as EnclaveRefusal).errorType).toBe("SELF_USE_HAND_IN_EXISTS");
  });

  test("a reply sealed to another device cannot be opened here", async () => {
    const r = await rig();
    const other = await loadOrCreateDeviceKeys(memoryKeyStore());
    const wrong: EnclaveClient = { ...r.m.enclave, name: "wrong reply", async handIn(id, req, s) {
      const env = await r.m.enclave.handIn(id, req, s);
      const { seal: hpkeSeal } = await import("../src/selfuse/hpke");
      return hpkeSeal(other.session.pub, "airlock.reply.v1|x|y", new TextEncoder().encode("{}")).then((e) => ({ ...e, suite: env.suite }));
    } };
    const err = await r.run({ enclave: wrong }).catch((e) => e);
    expect(err).toBeInstanceOf(ReplyError);
    expect((err as ReplyError).code).toBe("open");
  });
});

describe("controller, mode attested", () => {
  async function crig(opts: { confirm?: boolean; records?: SelfUseRecord[] } = {}) {
    const keys = await loadOrCreateDeviceKeys(memoryKeyStore());
    const kv = memoryKV();
    const store = createStore<AppState, Action>(reduce, initialState({ ...DEFAULTS, mode: "attested" }));
    const clock = { t: T0 };
    const m = await createMockAttested({ now: () => clock.t, records: opts.records });
    const make = () => createController({ kv, keys, store, now: () => new Date(clock.t), attested: async () => ({ enclave: m.enclave, aa: m.aa, policy: m.policy }), confirmAttestation: async () => opts.confirm ?? true });
    return { c: make(), make, kv, store, clock, m };
  }

  test("refresh stores only the sealed envelope and the verification record; boot re-opens it; 7-day life deletes it", async () => {
    const r = await crig();
    await r.c.boot();
    await r.c.refresh();
    let s = r.store.get();
    expect(s.phase).toBe("idle");
    expect(s.attested?.insights.recordsIn).toBe(91);
    expect(s.attested?.verified.agentManifestDigest).toBe(MOCK_AGENT_DIGEST);
    expect(s.attested?.verified.ukiDigest).toBe(MOCK_UKI_DIGEST);
    expect(s.attested?.accessRecord?.receipts.length).toBeGreaterThan(0);
    expect(s.cadence?.fetchesLeft).toBe(29);
    const raw = JSON.stringify(await r.kv.get("selfUseReply"));
    expect(raw).toContain(AIRLOCK_SUITE);
    expect(raw).not.toContain("SCHOOL");
    expect(raw).not.toContain("outflowsByCategory");
    expect(await r.kv.get("job")).toBeUndefined();

    const c2 = r.make();
    r.store.dispatch({ t: "attested", attested: null });
    await c2.boot();
    expect(r.store.get().attested?.insights.recordsIn).toBe(91);

    r.clock.t += SELF_USE_DATA_LIFE_MS;
    const c3 = r.make();
    await c3.boot();
    s = r.store.get();
    expect(s.attested).toBeNull();
    expect(await r.kv.get("selfUseReply")).toBeUndefined();
    expect(s.status).toContain("7-day");
  });

  test("declining leaves nothing stored and spends no fetch", async () => {
    const r = await crig({ confirm: false });
    await r.c.boot();
    await r.c.refresh();
    const s = r.store.get();
    expect(s.phase).toBe("idle");
    expect(s.status).toContain("Not confirmed");
    expect(s.attested).toBeNull();
    expect(await r.kv.get("selfUseReply")).toBeUndefined();
    expect(s.cadence?.fetchesLeft).toBe(30);
  });

  test("records not marked synthetic are refused by the (mock) enclave; the app shows the refusal", async () => {
    const r = await crig({ records: [ALL[0]!, { ...ALL[1]!, narration: "UPI/PAYEE" }] });
    await r.c.boot();
    await r.c.refresh();
    expect(r.store.get().phase).toBe("error");
    expect(r.store.get().status.toLowerCase()).toContain("synthetic");
  });

  test("over https without a hardware verifier the app refuses before asking, by name", async () => {
    const keys = await loadOrCreateDeviceKeys(memoryKeyStore());
    const kv = memoryKV();
    const m = await createMockAttested({ now: () => T0 });
    const store = createStore<AppState, Action>(reduce, initialState({ ...DEFAULTS, mode: "attested", attestedUrl: "https://backend.invalid", attestedTrust: JSON.stringify({ listSigner: m.policy.roots.listSigner, approvedList: m.policy.approvedList }) }));
    const offer = await m.enclave.openSession({ replyKey: sessionReplyKey(keys) });
    globalThis.fetch = (async () => new Response(JSON.stringify(offer), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const c = createController({ kv, keys, store, now: () => new Date(T0), confirmAttestation: async () => true });
    await c.boot();
    await c.refresh();
    expect(store.get().phase).toBe("error");
    expect(store.get().status).toContain("hardware evidence does not verify");
  });

  test("forget deletes the stored result", async () => {
    const r = await crig();
    await r.c.boot();
    await r.c.refresh();
    expect(await r.kv.get("selfUseReply")).toBeDefined();
    (globalThis as { indexedDB?: unknown }).indexedDB ??= { deleteDatabase: () => ({ set onsuccess(f: () => void) { f(); }, set onerror(_: unknown) { /* */ }, set onblocked(_: unknown) { /* */ } }) };
    await r.c.forget();
    expect(await r.kv.get("selfUseReply")).toBeUndefined();
  });
});

describe("PoC bypass of the hardware evidence check (sandbox only; the verifier is a later build)", () => {
  const pocOf = (m: Awaited<ReturnType<typeof createMockAttested>>) => ({ ...m.policy, hardwareCheck: "skip-poc" as const });

  test("completes without consulting any verifier, and says plainly that it did not verify", async () => {
    const { m, run } = await rig();
    const r = await run({ policy: { ...pocOf(m), verifier: { name: "must not be called", verify: async () => { throw new Error("verifier consulted"); } } } });
    expect(r.verified.hardwareVerified).toBe(false);
    expect(r.verified.platform).toContain("NOT VERIFIED");
    expect(r.verified.ukiDigest).toBe("not verified");
    expect(r.insights.totals.spend).toBeGreaterThan(0);
  });

  test("the AA still checks the attestation before it binds: a forged one gets no binding", async () => {
    const { m, run } = await rig();
    const forged = { ...m.enclave, openSession: async (q: Parameters<typeof m.enclave.openSession>[0], s?: AbortSignal) => ({ ...(await m.enclave.openSession(q, s)), attestation: { mode: "x", token: "garbage" } }) };
    await expect(run({ policy: pocOf(m), enclave: forged as typeof m.enclave })).rejects.toThrow();
  });

  test("still refuses a bundle carrying another reply key, an expired fetch key, and a bundle missing a self-use field", async () => {
    for (const [tamper, code] of [[{ replyKey: { kty: "OKP" as const, crv: "X25519", x: "A".repeat(43) } }, "reply-key"], [{ fetchKeyExpired: true }, "fetch-key-expired"], [{ dropDeviceKey: true }, "bundle"]] as const) {
      const { m, run } = await rig({ tamper });
      const e = await run({ policy: pocOf(m) }).catch((x) => x);
      expect(e instanceof AttestationError ? e.code : String(e)).toBe(code);
    }
  });

  test("never accepts a production bundle", async () => {
    const { m, run } = await rig();
    const prod = { ...m.enclave, openSession: async (q: Parameters<typeof m.enclave.openSession>[0], s?: AbortSignal) => { const o = await m.enclave.openSession(q, s); return { ...o, bundle: { ...o.bundle, environment: "production" } }; } };
    const e = await run({ policy: pocOf(m), enclave: prod as typeof m.enclave }).catch((x) => x);
    expect(e).toBeInstanceOf(AttestationError);
    expect((e as AttestationError).code).toBe("evidence");
  });

  test("asks the AA for nothing when the customer declines, same as the verified path", async () => {
    const { m, run } = await rig();
    const { spied, consents, binds } = spyAa(m.aa);
    await expect(run({ policy: pocOf(m), aa: spied, confirm: async () => false })).rejects.toBeInstanceOf(DeclinedError);
    expect(consents.length + binds.length).toBe(0);
  });
});
