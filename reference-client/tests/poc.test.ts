import { describe, expect, test } from "bun:test";
import { httpAttestedPolicy } from "../src/selfuse/policy";
import { POC_SKIP_HARDWARE_CHECK } from "../src/selfuse/poc";

const cfg = { attestedTrust: "", attestedAllowDebug: false };
const now = () => 0;

describe("build-time PoC switch", () => {
  test("is off unless the app was built with VITE_POC_SKIP_HARDWARE_CHECK=true", () => {
    expect(POC_SKIP_HARDWARE_CHECK).toBe(false);
  });
  test("off: the https path needs trust material and verifies (no hardware check is skipped)", () => {
    expect(() => httpAttestedPolicy(cfg, false, now)).toThrow("trust material");
    const p = httpAttestedPolicy({ attestedTrust: JSON.stringify({ listSigner: { kty: "EC", crv: "P-256", x: "x", y: "y" }, approvedList: "jws" }), attestedAllowDebug: false }, false, now);
    expect(p.hardwareCheck).toBeUndefined();
    expect(p.requireNonDebug).toBe(true);
  });
  test("on: no trust material needed, and the policy skips the hardware check", () => {
    expect(httpAttestedPolicy(cfg, true, now).hardwareCheck).toBe("skip-poc");
  });
});
