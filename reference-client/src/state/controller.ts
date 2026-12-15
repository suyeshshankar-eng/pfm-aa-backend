/**
 * The controller: the only place that touches the network, the keys and the disk.
 * The view dispatches intents here; this dispatches facts to the store.
 *
 *   boot      render the stored ledger (no job), apply any reply that arrived but was not applied,
 *             and re-attach to a job that was in flight when the app died
 *   refresh   one budgeted DELTA job → merge into the ledger → re-derive
 *   resume    re-attach to a sent job by jobId (never re-sends)
 *   cancel    stop polling now; the job may still finish on the far side and is not applied
 */
import { deriveInsights } from "../analysis/derive";
import type { DeviceKeys } from "../lib/keys";
import type { KV } from "../lib/storage";
import { LegacyReply, PfmRequestError, openStoredDelta, requestDelta, resumeDelta, type DeltaResult, type SessionDeps } from "../pfm/session";
import { CancelledError, ReplyTimeoutError } from "../transport/types";
import { isTransient } from "../lib/retry";
import { decide } from "./cadence";
import type { Action, AppState } from "./app";
import type { Config, Secrets } from "./config";
import { buildTransport, type BuildEnv, type TransportBundle } from "./transports";
import { isPending, loadJob, saveJob, type JobRecord } from "./jobs";
import { buildDeltaRequest, loadLedger, mergeDelta, saveLedger, type Ledger, emptyLedger } from "./ledger";
import type { Store } from "./store";
import { SELF_USE_DATA_LIFE_MS, expired, fixtureSource, ingest, purge, type RecordSource } from "./selfUse";
import { recordFetch } from "./cadence";
import { AttestationError, pocPolicy, unavailableVerifier, type AttestationPolicy, type VerifiedAttestation } from "../selfuse/evidence";
import { DeclinedError, ReplyError, openSealedReply, runAttestedSelfUse, type AccessRecord, type EnclaveClient, type SelfUseAa } from "../selfuse/attested";
import type { Envelope } from "../selfuse/hpke";
import { createHttpEnclaveClient } from "../selfuse/http";
import { createMockAttested } from "../mock/attestedEnclave";
import type { AttestedView } from "./app";

/** Attested self-use: the three parties the flow needs. Built from config, or injected by tests / the AA's app. */
export interface AttestedParties {
  enclave: EnclaveClient;
  aa: SelfUseAa;
  policy: AttestationPolicy;
}

/** What is persisted after an attested access: the sealed envelope and the verification record. Never plaintext. */
interface StoredAttested {
  sealed: Envelope;
  verified: VerifiedAttestation;
  consentId: string;
  fetchedAt: string;
  accessRecord: AccessRecord | null;
}
const ATTESTED_KEY = "selfUseReply";

/** Refusals that mean "your credentials do not verify here", not "your request is wrong". */
const STALE_CREDENTIALS = new Set(["PresentationInvalidError", "IssuerKeyUnauthorisedError", "ConsentVcExpiredError"]);

export interface ControllerDeps {
  kv: KV;
  keys: DeviceKeys;
  store: Store<AppState, Action>;
  now?: () => Date;
  /** Test seam for the mock enclave's AA window. */
  mockProcess?: BuildEnv["mockProcess"];
  newJobId?: () => string;
  mockLatencyMs?: number;
  /** Test seam: wrap the built transport (e.g. to drop a connection or capture replies). */
  wrapTransport?: (b: TransportBundle) => TransportBundle;
  /** Self-use (device) mode: where already-decrypted records come from. Default: the synthetic fixture. */
  selfUseSource?: RecordSource;
  /** Attested self-use: enclave, AA and policy. Default: built from config (the in-app mock, or https with the configured trust material). */
  attested?: (cfg: Config) => Promise<AttestedParties>;
  /** Attested self-use, step 6: show the customer what was verified and get a yes/no. Required for mode "attested". */
  confirmAttestation?: (v: VerifiedAttestation) => Promise<boolean>;
}

export function createController(d: ControllerDeps) {
  const secrets: Secrets = { token: "", bundleText: "", accessKey: "" };
  const now = () => d.now?.() ?? new Date();
  let ledger: Ledger = emptyLedger();
  let abort: AbortController | null = null;
  const say = (line: string) => d.store.dispatch({ t: "log", line: `${now().toLocaleTimeString()}  ${line}` });

  const publish = () => {
    const c = decide(ledger.cadence, now());
    d.store.dispatch({
      t: "cadence",
      cadence: { manualAllowed: c.manualAllowed, due: c.due, reason: c.reason, nextDueAt: c.nextDueAt?.toISOString() ?? null, fetchesLeft: c.fetchesLeft, lastFetchAt: ledger.cadence.lastFetchAt },
    });
    d.store.dispatch({ t: "insights", insights: ledger.txns.length ? deriveInsights(ledger.txns) : null, ledgerTxns: ledger.txns.length });
  };

  const config = (): Config => d.store.get().config;

  /** Self-use data life: drop a device-mode ledger that has outlived it. Returns true if it did. */
  async function expire(): Promise<boolean> {
    if (!expired(ledger, now())) return false;
    ledger = purge(ledger);
    await saveLedger(d.kv, d.keys, ledger);
    say("self-use data life reached: stored transactions deleted from this device");
    return true;
  }

  /** Self-use refresh: label and derive on this device. No job, no credentials, no network call. */
  async function refreshOnDevice(): Promise<void> {
    const started = Date.now();
    d.store.dispatch({ t: "phase", phase: "working", status: "Working on this device…" });
    try {
      const before = ledger.txns.length;
      ledger = await ingest(ledger, await (d.selfUseSource ?? fixtureSource)(), now());
      await saveLedger(d.kv, d.keys, ledger);
      d.store.dispatch({ t: "lastRun", lastRun: { modelCalls: 0, keysCached: 0, newTxns: Math.max(0, ledger.txns.length - before), ms: Date.now() - started } });
      publish();
      d.store.dispatch({ t: "phase", phase: "idle", status: "" });
      say(`on device: ${ledger.txns.length} transactions labelled by rules; nothing left this device`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      d.store.dispatch({ t: "phase", phase: "error", status: msg });
      say(`error: ${msg}`);
    }
  }
  /** Attested self-use parties from config: the in-app mock, or the backend session API over https, verified against the configured trust material. */
  async function attestedFromConfig(cfg: Config): Promise<AttestedParties> {
    if (!cfg.attestedUrl.trim()) {
      const m = await createMockAttested({ now: () => now().getTime() });
      return { enclave: m.enclave, aa: m.aa, policy: { ...m.policy, requireNonDebug: !cfg.attestedAllowDebug } };
    }
    if (cfg.attestedSkipHardware) {
      // PoC: the hardware evidence is not checked (integration guide, package D, is a later build). Sandbox bundles only.
      const m = await createMockAttested({ now: () => now().getTime() });
      return { enclave: createHttpEnclaveClient({ baseUrl: cfg.attestedUrl.trim() }), aa: m.aa, policy: pocPolicy(() => now().getTime()) };
    }
    let trust: { listSigner?: unknown; approvedList?: unknown };
    try {
      trust = JSON.parse(cfg.attestedTrust);
    } catch {
      throw new Error("attested mode over https needs the trust material: JSON with listSigner (P-256 JWK) and approvedList (JWS)");
    }
    if (!trust.listSigner || typeof trust.approvedList !== "string") throw new Error("trust material: listSigner and approvedList are required");
    const m = await createMockAttested({ now: () => now().getTime() }); // only its AA is used: Saafe's consent and binding calls are not wired here
    return {
      enclave: createHttpEnclaveClient({ baseUrl: cfg.attestedUrl.trim() }),
      aa: m.aa,
      policy: { roots: { listSigner: trust.listSigner as AttestationPolicy["roots"]["listSigner"] }, approvedList: trust.approvedList, verifier: unavailableVerifier, requireNonDebug: !cfg.attestedAllowDebug, now: () => now().getTime() },
    };
  }

  async function openStoredAttested(s: StoredAttested): Promise<AttestedView> {
    const r = await openSealedReply(d.keys, s.sealed, s.verified.runId, s.verified.agentManifestDigest);
    return { insights: r.insights, verified: s.verified, consentId: s.consentId, fetchedAt: s.fetchedAt, accessRecord: s.accessRecord };
  }

  /** Attested self-use: drop a stored result that has outlived the data life. Returns true if it did. */
  async function expireAttested(): Promise<boolean> {
    const s = await d.kv.get<StoredAttested>(ATTESTED_KEY);
    if (!s || now().getTime() - Date.parse(s.fetchedAt) < SELF_USE_DATA_LIFE_MS) return false;
    await d.kv.delete(ATTESTED_KEY);
    d.store.dispatch({ t: "attested", attested: null });
    say("self-use data life reached: the stored result was deleted from this device");
    return true;
  }

  /**
   * Attested self-use refresh: verify the enclave, let the customer confirm, create the consent, have the AA
   * bind the enclave's device key, hand both in, open. Nothing is sent to the AA before the customer confirms.
   */
  async function refreshAttested(): Promise<void> {
    const started = Date.now();
    abort = new AbortController();
    d.store.dispatch({ t: "phase", phase: "working", status: "Checking the enclave…" });
    try {
      const confirm = d.confirmAttestation ?? (async () => { throw new Error("attested mode needs a confirmation step (confirmAttestation)"); });
      const p = await (d.attested ?? attestedFromConfig)(config());
      say(`enclave: ${p.enclave.name} · AA: ${p.aa.name}`);
      const r = await runAttestedSelfUse({ keys: d.keys, enclave: p.enclave, aa: p.aa, policy: p.policy, confirm: async (v) => { d.store.dispatch({ t: "phase", phase: "working", status: "Waiting for your confirmation…" }); return confirm(v); }, now: () => now().getTime() }, say, abort.signal);
      const fetchedAt = now().toISOString();
      const stored: StoredAttested = { sealed: r.sealed, verified: r.verified, consentId: r.consentId, fetchedAt, accessRecord: r.accessRecord };
      await d.kv.set(ATTESTED_KEY, stored); // sealed to this device's session key; the only form on disk
      ledger = { ...ledger, cadence: recordFetch(ledger.cadence, now(), Number(r.insights.recordsIn ?? 0)) };
      await saveLedger(d.kv, d.keys, ledger);
      d.store.dispatch({ t: "attested", attested: { insights: r.insights, verified: r.verified, consentId: r.consentId, fetchedAt, accessRecord: r.accessRecord } });
      d.store.dispatch({ t: "lastRun", lastRun: { modelCalls: 0, keysCached: 0, newTxns: Number(r.insights.recordsIn ?? 0), ms: Date.now() - started } });
      publish();
      d.store.dispatch({ t: "phase", phase: "idle", status: "" });
      say(`attested: ${r.insights.recordsIn} transactions processed in the verified image; only the sealed result reached this device`);
    } catch (e) {
      if (e instanceof DeclinedError) {
        d.store.dispatch({ t: "phase", phase: "idle", status: "Not confirmed. Nothing was requested from the Account Aggregator." });
        say("customer declined; no consent or binding was requested");
      } else if (e instanceof AttestationError) {
        const why: Record<string, string> = {
          bundle: "its key bundle is malformed", "reply-key": "its key bundle does not carry this device's reply key", "fetch-key-expired": "its fetch key has already expired",
          evidence: "its hardware evidence does not verify", "nonce-mismatch": "its evidence is not over the key bundle it offered", "debug-build": "it is in debug mode",
          "list-signature": "the approved list does not verify", "image-not-approved": "its image or agent is not on the approved list", "agent-mismatch": "the measured agent is not the one in the bundle",
        };
        d.store.dispatch({ t: "phase", phase: "error", status: `The enclave could not be verified: ${why[e.code] ?? e.code}. Nothing was requested.` });
        say(`attestation refused on this device: ${e.message}`);
      } else if (e instanceof ReplyError) {
        const why = { envelope: "The reply is not a sealed envelope.", open: "The reply could not be opened with this device's key.", shape: "The reply opened, but its shape is not one this app renders." }[e.code];
        d.store.dispatch({ t: "phase", phase: "error", status: why });
        say(`reply refused on this device: ${e.code}`);
      } else if (e instanceof CancelledError) {
        d.store.dispatch({ t: "phase", phase: "idle", status: "Cancelled." });
        say("cancelled");
      } else {
        const msg = e instanceof PfmRequestError ? `Refused by the enclave: ${e.errorType}` : e instanceof Error ? e.message : String(e);
        d.store.dispatch({ t: "phase", phase: "error", status: msg });
        say(`error: ${msg}`);
      }
    } finally {
      abort = null;
    }
  }

  const session = async (signal: AbortSignal): Promise<SessionDeps> => {
    const built = await buildTransport(config(), secrets, { kv: d.kv, mockProcess: d.mockProcess, mockLatencyMs: d.mockLatencyMs, signal });
    const b = d.wrapTransport ? d.wrapTransport(built) : built;
    say(`transport: ${b.transport.name}`);
    return { keys: d.keys, transport: b.transport, credentials: b.credentials, audience: b.audience, newJobId: d.newJobId };
  };

  const setJob = async (j: JobRecord, patch: Partial<JobRecord>): Promise<JobRecord> => {
    const next = { ...j, ...patch, updatedAt: now().getTime() };
    await saveJob(d.kv, next);
    return next;
  };

  /** Merge a delta into the ledger and mark the job applied. Idempotent per jobId. */
  async function apply(job: JobRecord, res: DeltaResult, ms: number): Promise<void> {
    const merged = mergeDelta(ledger, res.delta, now());
    ledger = merged.ledger;
    await saveLedger(d.kv, d.keys, ledger);
    await setJob(job, { status: "applied", sealedReply: undefined, error: undefined });
    d.store.dispatch({ t: "pending", jobId: null });
    const m = res.meta as { modelCalls?: number; keysCached?: number };
    d.store.dispatch({ t: "lastRun", lastRun: { modelCalls: Number(m.modelCalls ?? Object.keys(res.delta.newDecisions).length), keysCached: Number(m.keysCached ?? 0), newTxns: merged.added, ms } });
    publish();
    say(`applied: ${merged.added} new transactions, ${Object.keys(res.delta.newDecisions).length} model decisions`);
  }

  /** Classify a failure: final (enclave refusal) vs interrupted (can be resumed). */
  async function fail(job: JobRecord | undefined, e: unknown): Promise<void> {
    if (e instanceof CancelledError) {
      if (job) await setJob(job, { status: "cancelled" });
      d.store.dispatch({ t: "pending", jobId: null });
      d.store.dispatch({ t: "phase", phase: "idle", status: "Cancelled." });
      say("cancelled");
      return;
    }
    if (job?.status === "replied") {
      // The reply is safely on disk but could not be applied (e.g. storage full). Keep it: boot() applies it next launch.
      const msg = `Reply received but could not be saved (${e instanceof Error ? e.message : String(e)}). It is kept and will be applied on next launch.`;
      d.store.dispatch({ t: "pending", jobId: job.jobId });
      d.store.dispatch({ t: "phase", phase: "error", status: msg });
      say(`error: ${msg}`);
      return;
    }
    const transient = e instanceof ReplyTimeoutError || isTransient(e);
    if (transient && job && job.status === "sent") {
      d.store.dispatch({ t: "pending", jobId: job.jobId });
      d.store.dispatch({ t: "phase", phase: "interrupted", status: "The request is still pending. Tap Resume to re-attach; nothing is sent twice." });
      say(`interrupted: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const msg = e instanceof PfmRequestError ? (e.errorType === "ResumeUnsupported" ? "This connection cannot re-attach to an earlier request." : `Refused by the enclave: ${e.errorType}`) : e instanceof Error ? e.message : String(e);
    if (job) await setJob(job, { status: e instanceof PfmRequestError && e.errorType === "ResumeUnsupported" ? "lost" : "failed", error: msg });
    d.store.dispatch({ t: "pending", jobId: null });
    d.store.dispatch({ t: "phase", phase: "error", status: msg });
    say(`error: ${msg}`);
  }

  async function run(job: JobRecord | undefined, go: (signal: AbortSignal) => Promise<{ job: JobRecord | undefined; res: DeltaResult }>): Promise<void> {
    abort = new AbortController();
    const started = Date.now();
    d.store.dispatch({ t: "phase", phase: "working", status: "Working…" });
    let current = job;
    try {
      const r = await go(abort.signal);
      current = r.job;
      await apply(r.job!, r.res, Date.now() - started);
      d.store.dispatch({ t: "phase", phase: "idle", status: "" });
    } catch (e) {
      if (e instanceof LegacyReply) {
        const j = (await loadJob(d.kv)) ?? current;
        if (j) await setJob(j, { status: "applied", sealedReply: undefined });
        d.store.dispatch({ t: "pending", jobId: null });
        d.store.dispatch({ t: "legacy", doc: e.insights as Record<string, unknown> });
        d.store.dispatch({ t: "phase", phase: "idle", status: "This enclave does not support incremental mode yet; showing its full result (nothing is stored on this device)." });
        say("legacy enclave: full document shown, ledger unchanged");
      } else {
        await fail((await loadJob(d.kv)) ?? current, e);
      }
    } finally {
      abort = null;
    }
  }

  /** The persistence hooks every send/resume shares. */
  const hooks = (jobRef: { j?: JobRecord }) => ({
    onReply: async (_id: string, output: string) => {
      jobRef.j = await setJob(jobRef.j!, { status: "replied", sealedReply: output }); // sealed reply on disk before the transport acks
    },
  });

  return {
    secrets,
    getLedger: () => ledger,

    setConfig(partial: Partial<Config>) {
      const config = { ...d.store.get().config, ...partial };
      d.store.dispatch({ t: "config", config });
      void d.kv.set("config", config); // persisted on change, not only on click
    },

    async boot(): Promise<void> {
      ledger = await loadLedger(d.kv, d.keys);
      const dropped = await expire();
      publish();
      if (dropped) d.store.dispatch({ t: "phase", phase: "idle", status: "Stored transactions passed their 7-day data life and were deleted. Refresh to fetch again." });
      if (await expireAttested()) d.store.dispatch({ t: "phase", phase: "idle", status: "The stored result passed its 7-day data life and was deleted. Refresh to fetch again." });
      else if (config().mode === "attested") {
        const s = await d.kv.get<StoredAttested>(ATTESTED_KEY);
        if (s) {
          try {
            if (typeof s.verified?.deviceKeyJkt !== "string") throw new Error("stored without a device key"); // no device key in the record: drop it
            d.store.dispatch({ t: "attested", attested: await openStoredAttested(s) });
          } catch {
            await d.kv.delete(ATTESTED_KEY); // keys changed, or an old record: unreadable by design
          }
        }
      }
      const job = await loadJob(d.kv);
      if (!isPending(job)) return;
      if (job.status === "replied" && job.sealedReply) {
        // A reply reached the device but the app died before applying it: no network needed.
        say("applying a reply that arrived before the app was closed");
        try {
          await apply(job, await openStoredDelta(d.keys, job.jobId, job.sealedReply), 0);
        } catch (e) {
          await fail(job, e);
        }
        return;
      }
      d.store.dispatch({ t: "pending", jobId: job.jobId });
      d.store.dispatch({ t: "phase", phase: "interrupted", status: "A request was in flight when the app closed." });
      if (config().mode === "relay") void this.resume(); // the relay needs no pasted secret: re-attach now
    },

    /** One budgeted delta refresh. `manual` is a user tap; there is no automatic caller. */
    async refresh(): Promise<void> {
      if (d.store.get().phase === "working") return;
      const c = decide(ledger.cadence, now());
      if (!c.manualAllowed) {
        d.store.dispatch({ t: "phase", phase: "idle", status: c.reason ?? "Refresh not available right now." });
        return;
      }
      if (config().mode === "device") return refreshOnDevice();
      if (config().mode === "attested") return refreshAttested();
      const ref: { j?: JobRecord } = {};
      const once = async (signal: AbortSignal) => {
        const sess = await session(signal);
        return requestDelta(sess, buildDeltaRequest(ledger), say, {
          signal,
          onSent: async (jobId) => {
            ref.j = { jobId, mode: config().mode, status: "sent", createdAt: now().getTime(), updatedAt: now().getTime() };
            await saveJob(d.kv, ref.j); // persisted BEFORE the network call
            d.store.dispatch({ t: "pending", jobId });
          },
          ...hooks(ref),
        });
      };
      await run(undefined, async (signal) => {
        try {
          return { job: ref.j, res: await once(signal) };
        } catch (e) {
          // Cached credentials can go stale when the far side's issuer changes (restart, new revision).
          // The refusal happens before any work, so drop the cache and retry ONCE with fresh credentials.
          if (!(e instanceof PfmRequestError) || !STALE_CREDENTIALS.has(e.errorType)) throw e;
          say("credentials rejected by the enclave; fetching fresh ones and retrying once");
          await d.kv.delete(`creds:${config().relayUrl.trim()}`);
          const res = await once(signal);
          return { job: ref.j, res };
        }
      });
    },

    async resume(): Promise<void> {
      if (d.store.get().phase === "working") return;
      const job = await loadJob(d.kv);
      if (!isPending(job)) return;
      const ref: { j?: JobRecord } = { j: job };
      await run(job, async (signal) => {
        const s = await session(signal);
        const res = await resumeDelta(s, job.jobId, say, { signal, ...hooks(ref) });
        return { job: ref.j, res };
      });
    },

    cancel(): void {
      abort?.abort();
    },

    /** Delete keys, ledger, job and cached credentials. Awaits the IndexedDB delete (the old code did not). */
    async forget(): Promise<void> {
      abort?.abort();
      await new Promise<void>((resolve) => {
        const r = indexedDB.deleteDatabase("pfm-device");
        r.onsuccess = r.onerror = r.onblocked = () => resolve();
      });
      for (const k of ["bundle", "ledger", "job", "lastSealed", "config", ATTESTED_KEY]) await d.kv.delete(k);
      ledger = emptyLedger();
      d.store.dispatch({ t: "reset" });
    },
  };
}
