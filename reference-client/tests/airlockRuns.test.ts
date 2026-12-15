import { expect, test } from "bun:test";
import { RunFailedError, runViaAirlock } from "../src/transport/airlockRuns";

const seq = (views: unknown[]) => {
  let i = 0;
  const calls: string[] = [];
  const f = (async (url: string, init: any) => {
    calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    expect(init.headers.authorization).toBe("Bearer T");
    if (init.method === "POST") return new Response(JSON.stringify({ id: "11111111-1111-1111-1111-111111111111" }), { status: 202 });
    return new Response(JSON.stringify(views[Math.min(i++, views.length - 1)]));
  }) as unknown as typeof fetch;
  return { f, calls };
};

test("polls through stages to the answer and evidence", async () => {
  const s = seq([{ status: "running", stage: "starting" }, { status: "running", stage: "running", runId: "r" }, { status: "completed", stage: "fetching_reply", runId: "r", answer: { a: 1 }, evidence: { runId: "r" } }]);
  const stages: string[] = [];
  const r = await runViaAirlock({ baseUrl: "https://b/", token: "T", fetchImpl: s.f, sleep: async () => undefined, onStage: (x) => stages.push(x) });
  expect(r.answer).toEqual({ a: 1 });
  expect(stages).toEqual(["starting", "running", "fetching_reply"]);
  expect(s.calls[0]).toBe("POST /v1/runs");
});

test("a failed run throws with the receipt refusals", async () => {
  const s = seq([{ status: "failed", stage: "running", error: { type: "RunRefusedError", refusals: [["fi.refused", "fi_fetch_timeout"]] } }]);
  const e = await runViaAirlock({ baseUrl: "https://b", token: "T", fetchImpl: s.f, sleep: async () => undefined }).catch((x) => x);
  expect(e).toBeInstanceOf(RunFailedError);
  expect(e.message).toContain("fi.refused fi_fetch_timeout");
});

test("gives up after maxMs", async () => {
  const s = seq([{ status: "running", stage: "running" }]);
  await expect(runViaAirlock({ baseUrl: "https://b", token: "T", fetchImpl: s.f, maxMs: -1, sleep: async () => undefined })).rejects.toThrow("timed out");
});
