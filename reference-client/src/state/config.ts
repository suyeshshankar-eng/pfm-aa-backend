import type { Env } from "../transport/names";

export interface Config {
  mode: "mock" | "relay" | "airlock" | "pubsub" | "device" | "attested";
  env: Env;
  partner: string;
  relayUrl: string;
  /** Attested self-use: the AA backend's session API (src/selfuse/http.ts contract). Empty = the in-app mock enclave. */
  attestedUrl: string;
  /** Attested self-use: JSON `{ "listSigner": <P-256 JWK>, "approvedList": "<JWS>" }`, the deployment's trust material. Ignored for the mock. */
  attestedTrust: string;
  /** Attested self-use: accept a debug TD. Sandbox only; the UI says so. */
  attestedAllowDebug: boolean;
  /** PoC only: skip the hardware evidence check on the https path. Sandbox bundles only. */
  attestedSkipHardware: boolean;
}

// Default: attested self-use against the in-app mock (no network). The other modes are Sahamati demo transports.
export const DEFAULTS: Config = { mode: "attested", env: "sandbox", partner: "pfm", relayUrl: "http://localhost:8787", attestedUrl: "", attestedTrust: "", attestedAllowDebug: false, attestedSkipHardware: false };

/** Memory-only secrets: never persisted, dropped when the app closes. */
export interface Secrets {
  token: string;
  bundleText: string;
  accessKey: string;
}
