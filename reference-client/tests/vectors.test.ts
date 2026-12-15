/** Replays vectors/*.json from the files alone, as a port in another language must. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { canonicalize } from "../src/lib/jcs";
import { bundleNonce } from "../src/selfuse/bundle";
import { AttestationError, readApprovedList, verifyAttestation } from "../src/selfuse/evidence";
import { open } from "../src/selfuse/hpke";
import { checkBinding, mockVerifier } from "../src/mock/attestedEnclave";

const v = (n: string) => JSON.parse(readFileSync(new URL(`../vectors/${n}`, import.meta.url), "utf8"));
const policyOf = (i: any) => ({ roots: { listSigner: i.trust.listSigner, hardware: i.trust.hardwareRoot }, approvedList: i.trust.approvedList, verifier: mockVerifier, requireNonDebug: i.policy.requireNonDebug, now: () => Date.parse(i.now) });
const unb64u = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));

describe("conformance vectors", () => {
  test("01 bundle canonical form and nonce", async () => {
    const x = v("01-bundle-nonce.json");
    expect(canonicalize(x.input.bundle)).toBe(x.expect.canonical);
    expect(await bundleNonce(x.input.bundle)).toBe(x.expect.nonce);
  });
  test("02 a verified session", async () => {
    const x = v("02-session-verified.json");
    const r = await verifyAttestation(x.input.attestation, x.input.bundle, x.input.deviceReplyKey, policyOf(x.input));
    expect(r.runId).toBe(x.expect.summary.runId);
    expect(r.deviceKeyJkt).toBe(x.expect.summary.deviceKeyJkt);
    expect(r.nonce).toBe(x.expect.nonce);
  });
  test("03 each refusal names its failure", async () => {
    for (const c of v("03-session-refused.json").cases) {
      const e = await verifyAttestation(c.input.attestation, c.input.bundle, c.input.deviceReplyKey, policyOf(c.input)).catch((x) => x);
      expect(e instanceof AttestationError ? e.code : String(e)).toBe(c.expect.failure);
    }
  });
  test("04 approved list", async () => {
    const x = v("04-approved-list.json");
    expect((await readApprovedList(x.input.jws, x.input.listSigner)).pairs).toEqual(x.expect.pairs);
    const e = await readApprovedList(x.negative.input.jws, x.negative.input.listSigner).catch((y) => y);
    expect(e.code).toBe(x.negative.expect.failure);
  });
  test("05 binding", async () => {
    const x = v("05-binding.json"), i = x.input, now = Date.parse(i.now);
    const ok: any = await checkBinding(i.binding, i.bindingKey, i.wantDeviceKeyJkt, i.wantRunId, now);
    expect(ok.claims).toEqual(x.expect.claims);
    for (const n of x.negatives) expect((await checkBinding(n.binding, i.bindingKey, i.wantDeviceKeyJkt, i.wantRunId, now) as any).reason).toBe(n.expect.reason);
  });
  test("06 reply envelope opens, and not for another run or agent", async () => {
    const x = v("06-reply-envelope.json"), i = x.input;
    const key = { kind: "x25519" as const, priv: unb64u(i.devicePrivateKeyRaw), pub: unb64u(i.devicePublicKeyRaw) };
    expect(new TextDecoder().decode(await open(key, i.envelope, i.info))).toBe(x.expect.plaintext);
    for (const n of x.negatives) await expect(open(key, i.envelope, n.info)).rejects.toThrow();
  });
  test("07 PoC hardware bypass: accepts and marks unverified; still refuses what it can check", async () => {
    const x = v("07-poc-hardware-bypass.json"), i = x.input;
    const pol = (n: any) => ({ roots: { listSigner: { kty: "EC", crv: "P-256", x: "", y: "" } }, approvedList: "", verifier: mockVerifier, requireNonDebug: false, hardwareCheck: "skip-poc" as const, now: () => Date.parse(n) });
    const r = await verifyAttestation(i.attestation, i.bundle, i.deviceReplyKey, pol(i.now));
    expect(r.hardwareVerified).toBe(false);
    expect(r.runId).toBe(x.expect.runId);
    expect(r.nonce).toBe(x.expect.nonce);
    for (const n of x.negatives) {
      const e = await verifyAttestation(n.input.attestation, n.input.bundle, n.input.deviceReplyKey, pol(n.input.now)).catch((y) => y);
      expect(e.code).toBe(n.expect.failure);
    }
  });
});
