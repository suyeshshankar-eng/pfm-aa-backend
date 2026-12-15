import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { didKeyFromP256Jwk } from "../src/lib/didkey";
import { payloadDigest } from "../src/vc/present";
import { memoryKeyStore, loadOrCreateDeviceKeys, publicJwk } from "../src/lib/keys";
import { rig } from "./helpers";
import { PfmRequestError } from "../src/pfm/session";
import type { Transport } from "../src/transport/types";

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");

describe("profile parity with the platform corpus", () => {
  test("payloadDigest reproduces the corpus digest byte for byte", async () => {
    const body = JSON.parse(fx("request-body.json"));
    expect(await payloadDigest(body)).toBe(fx("payload-digest.txt").trim());
  });
  test("payloadDigest ignores the vp key and key order", async () => {
    const a = await payloadDigest({ b: 1, a: [1, { y: 2, x: 1 }], vp: "x" });
    const b = await payloadDigest({ a: [1, { x: 1, y: 2 }], b: 1 });
    expect(a).toBe(b);
  });
});

describe("device keys", () => {
  test("private halves are non-extractable; public JWK carries no d; did:key is P-256", async () => {
    const k = await loadOrCreateDeviceKeys(memoryKeyStore());
    expect(k.holder.privateKey.extractable).toBe(false);
    expect(k.reply.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("jwk", k.holder.privateKey)).rejects.toThrow();
    const jwk = await publicJwk(k.holder.publicKey);
    expect("d" in jwk).toBe(false);
    expect(didKeyFromP256Jwk(jwk).startsWith("did:key:zDn")).toBe(true);
  });
  test("keys are stable across loads from the same store", async () => {
    const s = memoryKeyStore();
    const a = await loadOrCreateDeviceKeys(s);
    const b = await loadOrCreateDeviceKeys(s);
    expect(await publicJwk(a.holder.publicKey)).toEqual(await publicJwk(b.holder.publicKey));
  });
});

describe("request → verify → seal → unseal (mock enclave)", () => {
  test("happy path returns the insights document, decrypted only on the device", async () => {
    const r = await rig();
    const res = await r.run();
    expect(res.insights.schema).toBe("urn:sahamati:pfm-insights:2");
    expect(res.insights.recordsIn).toBe(91);
    expect(res.meta["recordsIn"]).toBe(91);
    expect(res.sealed.split(".").length).toBe(5); // compact JWE
    expect(res.provenance).toBeNull();
    expect(JSON.stringify(res.meta)).not.toContain("narration");
  });

  const tamper = (f: (b: Record<string, unknown>) => void) => (t: Transport): Transport => ({
    name: t.name,
    send: (job, ev) => {
      f(job.body);
      return t.send(job, ev);
    },
  });
  const refusal = async (r: Awaited<ReturnType<typeof rig>>) => {
    try {
      await r.run();
    } catch (e) {
      return (e as PfmRequestError).errorType;
    }
    return "none";
  };

  test("a relay that swaps the reply key breaks the digest", async () => {
    const other = await loadOrCreateDeviceKeys(memoryKeyStore());
    const otherJwk = await publicJwk(other.reply.publicKey);
    const r = await rig({ wrap: tamper((b) => (b["replyTo"] = otherJwk)) });
    expect(await refusal(r)).toBe("PayloadDigestMismatchError");
  });
  test("a typed consent field in a v2 body is refused", async () => {
    const r = await rig({ wrap: tamper((b) => (b["consent"] = { customerId: "customer-test-001" })) });
    expect(await refusal(r)).toBe("PresentationInvalidError");
  });
  test("wrong workload audience", async () => {
    const r = await rig();
    r.deps.audience = "urn:sahamati:cs-workload:sandbox:other";
    expect(await refusal(r)).toBe("PresentationAudienceError");
  });
  test("expired presentation", async () => {
    const r = await rig();
    r.deps.now = () => Date.now() - 3_600_000;
    expect(await refusal(r)).toBe("PresentationExpiredError");
  });
  test("consent narrower than the data the enclave would fetch is rejected, not trimmed", async () => {
    const r = await rig({ accountLabels: ["acc-1"] });
    expect(await refusal(r)).toBe("ConsentRejectedError");
  });
  test("a replayed presentation is refused", async () => {
    let first: Record<string, unknown> | undefined;
    const r = await rig({
      wrap: (t) => ({ name: t.name, send: (job, ev) => { first ??= job.body; return t.send({ jobId: job.jobId, body: first }, ev); } }),
    });
    await r.run();
    expect(await refusal(r)).toBe("PresentationInvalidError"); // same jti (and a new jobId)
  });
  test("credentials not marked synthetic never leave the device", async () => {
    const r = await rig();
    const real = r.deps.credentials;
    r.deps.credentials = async (h) => {
      const b = await real(h);
      const [hd, pl, sg] = b.consent.split(".");
      const claims = JSON.parse(atob(pl!.replace(/-/g, "+").replace(/_/g, "/")));
      claims.credentialSubject.customerId = "cust-0042";
      const enc = btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      return { agent: b.agent, consent: `${hd}.${enc}.${sg}` };
    };
    await expect(r.run()).rejects.toThrow(/not marked synthetic/);
  });
});
