import { describe, expect, test } from "bun:test";
import { b64, b64Decode, fromUtf8, utf8 } from "../src/lib/bytes";
import { createQueueCrypto, type Envelope, type KmsCall } from "../src/transport/envelope";
import { createPubSubTransport } from "../src/transport/pubsub";
import type { PubSubClient, ReplyMessage } from "../src/transport/pubsubClient";
import { EnclaveRefusal, processJob, verifyJob } from "../src/mock/enclave";
import { ReplyTimeoutError } from "../src/transport/types";
import { names, rig } from "./helpers";

// Fake KMS: "wrapping" reverses the bytes. Enough to prove direction and layout, not security.
const flip = (b: Uint8Array) => Uint8Array.from(b).reverse();
const kms: KmsCall = async (path, body) =>
  path.endsWith(":encrypt")
    ? { ciphertext: b64(flip(b64Decode(body["plaintext"]!))) }
    : { plaintext: b64(flip(b64Decode(body["ciphertext"]!))) };

const crypt = createQueueCrypto({ requestKek: names.requestKek, replyKek: names.replyKek, kms });

describe("queue envelope", () => {
  test("round trips and has the IV‖CT‖TAG layout", async () => {
    const env = await crypt.encryptRequest(utf8("hello"));
    expect(b64Decode(env.ciphertext).length).toBe(12 + 5 + 16);
    const back = await crypt.decryptReply(env); // same fake key both ways
    expect(fromUtf8(back)).toBe("hello");
  });
  test("a flipped ciphertext byte fails (GCM)", async () => {
    const env = await crypt.encryptRequest(utf8("hello"));
    const blob = b64Decode(env.ciphertext);
    blob[14]! ^= 1;
    await expect(crypt.decryptReply({ ...env, ciphertext: b64(blob) })).rejects.toThrow();
  });
});

/** A queue with a mock enclave on the far side. */
function fakeQueue(trustOf: Parameters<typeof verifyJob>[2], opts: { silent?: boolean } = {}) {
  const log = { published: [] as Array<Record<string, string>>, modAcks: [] as string[][], acks: [] as string[][] };
  let reply: ReplyMessage[] = [];
  const client: PubSubClient = {
    async publish(topic, data, attributes) {
      expect(topic).toBe(names.requestTopic);
      log.published.push(attributes);
      if (opts.silent) return "m1";
      const body = JSON.parse(fromUtf8(await crypt.decryptReply(JSON.parse(fromUtf8(data)) as Envelope)));
      let attrs: Record<string, string> = { jobId: attributes["jobId"]!, outcome: "ok" };
      let payload = new Uint8Array();
      try {
        const scope = await verifyJob(body, attributes["jobId"]!, trustOf);
        payload = utf8(JSON.stringify(await crypt.encryptRequest(utf8(JSON.stringify({ output: await processJob(body, scope) })))));
      } catch (e) {
        attrs = { jobId: attributes["jobId"]!, outcome: "error", errorType: (e as EnclaveRefusal).errorType };
      }
      reply = [
        { ackId: "a-other", messageId: "x", attributes: { jobId: "someone-else", outcome: "ok" }, data: new Uint8Array() },
        { ackId: "a-mine", messageId: "y", attributes: attrs, data: payload },
      ];
      return "m1";
    },
    async pull() {
      const r = reply;
      reply = [];
      return r;
    },
    async ack(_s, ids) { log.acks.push(ids); },
    async modAck(_s, ids, secs) { expect(secs).toBe(0); log.modAcks.push(ids); },
  };
  return { client, log };
}

describe("pubsub transport", () => {
  test("publishes routing-only attributes, surrenders others' replies, acks its own, returns the insights", async () => {
    let q!: ReturnType<typeof fakeQueue>;
    const r = await rig({ transport: (trust) => { q = fakeQueue(trust); return createPubSubTransport({ names, pubsub: q.client, crypto: crypt, pollIntervalMs: 1 }); } });
    const res = await r.run();
    expect(res.insights.recordsIn).toBe(91);
    expect(Object.keys(q.log.published[0]!).sort()).toEqual(["agent", "jobId", "schemaVersion"]);
    expect(q.log.published[0]!["schemaVersion"]).toBe("2");
    expect(q.log.modAcks).toEqual([["a-other"]]);
    expect(q.log.acks).toEqual([["a-mine"]]);
  });
  test("an error reply surfaces only its errorType", async () => {
    const r = await rig({ accountLabels: ["acc-1"], transport: (trust) => createPubSubTransport({ names, pubsub: fakeQueue(trust).client, crypto: crypt, pollIntervalMs: 1 }) });
    await expect(r.run()).rejects.toMatchObject({ errorType: "ConsentRejectedError" });
  });
  test("times out with a pointer to the platform checks", async () => {
    const r = await rig({ transport: (trust) => createPubSubTransport({ names, pubsub: fakeQueue(trust, { silent: true }).client, crypto: crypt, pollIntervalMs: 1, timeoutMs: 30 }) });
    await expect(r.run()).rejects.toBeInstanceOf(ReplyTimeoutError);
  });
});
