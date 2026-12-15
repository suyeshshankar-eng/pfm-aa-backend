# pfm-client

Android client for the PFM (spend-analysis) use case. Tauri 2 + TypeScript; the
app logic runs on WebCrypto in the webview, Rust only hosts the window and the
app-private store. **Synthetic data only** — the app refuses to send credentials
that are not marked `SYNTHETIC-*` / `customer-test-*`.

## What it does

```
Target shape for a flow that has a regulated FIU. The enclave-side fetch is
designed, not built (see "Not done"); for a customer with no FIU, see
"Self-use mode" below.

 device                                   Pub/Sub (asia-south1)                 enclave (attested)
 ──────                                   ─────────────────────                 ──────────────────
 build job  {schema: cs-job:2, replyTo}
 sign VP over it (agent + consent VCs)
 encrypt under the slot's request key ──▶ cs-<slot>-requests ────────────────▶ pull · verify VP + consent VC
                                                                                 fetch from AA under the consent
                                                                                 analyse · seal to replyTo
 poll, decrypt envelope               ◀── cs-<slot>-replies-sub ◀───────────── publish reply (ciphertext)
 unseal with the device reply key → render
```

Both legs are outbound from the phone. The job carries **no records and no
consent field**: the consent is the credential, and the enclave is to fetch the data
(platform decision 2026-10-01; not built). The reply is a JWE sealed to a key only this
device holds, so anything in between sees counts and ciphertext.

## Run it

```sh
bun install
bun test                 # 104 tests: corpus parity, VP negatives, envelope, queue transport, state, self-use, attested self-use
bun run dev              # browser tab, mock enclave — no phone, no network
bunx tauri android dev   # on an emulator/device (JAVA_HOME=openjdk@17, ANDROID_HOME, NDK_HOME set)
bunx tauri android build --debug --apk --target aarch64
```

The app opens in attested self-use against the in-app mock, which needs no network. Queue mode needs the slot to exist and an enclave that
accepts schema-2 jobs — neither is true in the sandbox yet (see "Not done").

## Layout

| Path | Role |
|---|---|
| `src/vc/present.ts` | `vp+jwt` builder, profile `urn:sahamati:vc-profile:1`; `payloadDigest` over RFC 8785 JCS (vendored in `src/lib/jcs.ts`) |
| `src/lib/keys.ts` | Two non-extractable P-256 keys in IndexedDB: **holder** (signs, did:key) and **reply** (ECDH, the `replyTo` key) |
| `src/pfm/session.ts` | One round trip: job → VP → transport → unseal. Transport-agnostic |
| `src/transport/*` | `Transport` interface; Pub/Sub REST + KMS envelope (byte-compatible with `requester/`); resource names derived from `terraform/modules/partner` |
| `src/mock/*` | Mock issuer, mock enclave (verifies in the FIU-REBUILD-VC §3 order, same error names), mock transport. Fixture = a real worker output on synthetic records |
| `tests/` | Includes reproducing the platform corpus `payloadDigest` byte for byte |

## Decisions worth knowing

- **Holder signature covers `replyTo`.** `payloadDigest` is taken over the whole
  body minus `vp`, so a relaying backend cannot swap the device reply key without
  breaking the digest. This closes the key-substitution gap in
  `pfm-tee-kit/docs/PFM-DESIGN.md` §8 *once the enclave verifier ships*. Tested
  against the mock enclave only.
- **ES256 / P-256 holder, not Ed25519** (the corpus VP uses Ed25519). ES256 is in
  the profile's `acceptedAlgs`, and Ed25519 is not reliably available in Android
  WebView WebCrypto. The agent credential's `cnf` must carry this P-256 JWK.
- **Two keys, not one** — a signing key and a key-agreement key.
- **Presentation lifetime 120 s** (profile maximum 300).
- Wire attribute `schemaVersion` is `"2"` and attributes are routing-only
  (`jobId`, `agent`, `schemaVersion`); the holder DID is never in an attribute
  (ADR-004).

## Self-use mode ("On this device")

For a customer who requests their own data, with no FIU in the flow. Nothing is
sent anywhere: no job, no credentials, no enclave. The records are labelled by
`src/analysis/classify.ts` (a port of the kit's `rules-local` keyword decider)
and the insights are derived by the same `src/analysis/*` code the other modes
use. Nudges are ranked by severity; there is no model.

Why this mode exists. The enclave path is not open to a self-use request today:

| Source | Text |
|---|---|
| ReBIT, *Standards to enhance customer protection and user experience within the Account Aggregator framework*, v1.0.0, ReBIT/AA/TechStds/02, 30 April 2026, §5.3(i)(e) | "The encryption and decryption keys/secrets shall be generated on device only by the AA Client." |
| Same, §5.3(i)(f) | "Any data accessed by user (as an FI-U) from AA Client with approved consent shall be decrypted on customer's device only and shall remain on same device. AA server shall not have any access to it." |
| Sahamati Code of Conduct v2.2 (14 October 2026), CC049, Mandatory | "auto-fetch and/ or auto-sharing features are strictly disallowed on AA apps" |
| Sahamati fair-use template CT019 v1.0 (purpose 102, self use) | DataLife maximum 7 DAY; frequency maximum 45 per MONTH |

What the mode does about each:

- **Refresh is a user tap.** Nothing is scheduled or automatic.
- **7-day data life.** The stored transactions are deleted 7 days after the fetch
  that produced them (`SELF_USE_DATA_LIFE_MS` in `src/state/selfUse.ts`), checked
  at launch. The ledger is sealed to the device key on disk, as in the other modes.
- **Record source.** `RecordSource` in `src/state/selfUse.ts` stands in for the
  AA's own client, which generates the keys and decrypts on the device. Here it
  returns the synthetic fixture. Records whose narration is not marked
  `SYNTHETIC` are refused.

Limits, stated plainly:

- This is a reference. Sahamati Code of Conduct CC035 says an AA Client must be
  owned by an AA, so in production this code would ship inside the AA's own app.
- The classifier is the kit's deterministic floor. On the kit's 269-record
  synthetic corpus it measured 93.3 %; the decision model the enclave path was
  built for does not run on a phone.
- Whether insights derived from the data may be kept after the 7 days is
  **not verified**. This mode deletes the transactions and shows no insights
  after expiry.
- The proposal to permit attested processing for self-use is Sahamati's draft proposal
  on attested processing for self-use.

## PoC: bypassing the hardware evidence check

The device-side TDX/vTPM verifier is a later build. For the PoC, build the app with a flag:

```sh
VITE_POC_SKIP_HARDWARE_CHECK=true bunx tauri android build --apk --target aarch64   # or: bun run build:poc
```

The flag is read at build time (`src/selfuse/poc.ts`); there is no setting or stored config that
turns it on in a running app, and without it the https path verifies as before. When on, the https
attested path skips the hardware evidence check (policy `hardwareCheck: "skip-poc"`), accepts sandbox
bundles only, still checks the bundle form, reply key and fetch-key expiry, marks the result
`hardwareVerified = false` and shows it as NOT VERIFIED, with a banner in the app. Vector `07` covers
it. A production build must not set the flag.

## Attested self-use mode ("Attested enclave")

The app's half of an Airlock `self_use` run (Octic ADR 0041, plan 066 Part 2), as the
integration guide `../docs/saafe-pfm-app-integration.md` describes it: the same
self-use case as above, with the analysis done in an attested confidential VM run by Airlock
(Octic) instead of on the phone. The enclave is the customer's AA-client device for one
access: Saafe's AA binds the enclave's device key to the customer's consent, and the enclave
fetches under that binding. The app never makes the FI request and never handles financial
information. **Design only, not permitted today** (T2/T3 in the table above).

```
 step  who          what                                                           code
  2    app          opens a self-use session, sending its X25519 reply key (JWK)    EnclaveClient.openSession
  3-4  enclave      session bundle (run id, manifest digest, fi_dh_key with its      (returned unchanged)
                    nonce + expiry, device_key_jkt, reply_key) + raw attestation;
                    nonce = hex(SHA-256(JCS(bundle)))
  5    app          verifies ON THE DEVICE: bundle; its reply key; expiry;           src/selfuse/evidence.ts
                    evidence to its roots; nonce; not debug; agent; UKI + agent     src/selfuse/bundle.ts
                    on the signed approved list (typ airlock-approved+jwt)
  6    customer     sees what was verified; Continue / Stop                          confirmAttestation (in-page card)
  7    AA           self-use consent, purpose 102                                    SelfUseAa.createConsent  ← Saafe
  8    AA           binds the device key the attested bundle names, for its run      SelfUseAa.bind           ← Saafe
  9    app          consent id + binding to the run                                  EnclaveClient.handIn
 10-13 enclave      checks binding and consent, fetches as the bound device,        mock: src/mock/attestedEnclave.ts
                    masks, runs the agent, seals to the reply key, keys zeroised
 14    app          opens the Airlock envelope with its session key; fetches         src/selfuse/hpke.ts, answer.ts
                    the access record
```

Orchestration: `src/selfuse/attested.ts` (`runAttestedSelfUse`). Controller: mode `attested`
(`refreshAttested`). The two interfaces Saafe supplies, `SelfUseAa` and `EnclaveClient`, are in
that file; the guide maps the session API onto Airlock's routes.

Wire formats, all Airlock's or ReBIT's, none invented here:

- **Session bundle**: Airlock's `airlock.attestation.v1` self-use bundle. Nonce = lowercase hex
  SHA-256 over its RFC 8785 form (`src/lib/jcs.ts`). `tests/fixtures/bundle-self-use.json` is
  Airlock's `contract/fixtures/exchange/bundle-self-use.json`; the first test reproduces its
  canonical form and nonce byte for byte.
- **Approved list**: `airlock.approved.v1`, `pairs` of `{node_image, uki_digest,
  agent_manifest_digest}`, ES256 JWS with typ `airlock-approved+jwt` by the key-list signer.
- **Binding** (Airlock's stand-in until Saafe specifies its own): ES256 JWS, typ
  `airlock-binding+jwt`, claims `cnf.jkt`, `consent_id`, `run_id`, `iat`, `exp` (at most 300 s).
  The app only passes it on.
- **Reply**: Airlock's sealed envelope `{suite, enc, ct}`, HPKE base, DHKEM(X25519, HKDF-SHA256),
  HKDF-SHA256, ChaCha20-Poly1305, info `airlock.reply.v1|<run_id>|<manifest_digest>`, so
  `airlock open` and this app agree. Opened with the device's X25519 session key.
- **Answer**: the agent's JSON. Both this kit's insights document and the PFM Categorisation
  Agent's `{transactions, summary}` (pfm_agent v3) are rendered; anything else shows raw.

Rules the code enforces, each with a test in `tests/attested.test.ts` (35 tests):

- **Nothing is requested before verification and confirmation.** Refused evidence or a Stop
  tap leaves `createConsent` and `bind` uncalled.
- **The bundle must carry this device's reply key**, else `reply-key`; a bundle with some but
  not all self-use fields is `bundle`.
- **The evidence must be over exactly the bundle offered.** Any edit is `nonce-mismatch`.
- **The AA binds the bundle the device verified**, unchanged: the device key and run come
  from it, never from elsewhere.
- **Only the sealed envelope is stored** (`selfUseReply`), with the verification record and the
  access record (receipts only). Deleted 7 days after the fetch (CT019 data life, applied
  conservatively to the result; whether the template requires that is not verified).
- **A debug TD is refused** unless "Accept a debug TD" is ticked; a production build must not
  expose it.

What the mock proves and does not: `src/mock/attestedEnclave.ts` builds Airlock-shaped bundles,
signs its attestation, approved list, consent and binding with keys generated in-process, checks
the binding with Airlock's refusal reasons (`binding_malformed`, `_signature`, `_run`, `_key`,
`_expired`, `_consent`) and the consent with Airlock's rules (signed, purpose 102, DataLife at
most 7 days, in date), refuses a second hand-in, seals the synthetic records to the fetch key with
the Airlock envelope (a real FIP encrypts per ReBIT, X25519 + AES-GCM), and analyses with this
app's rules-local code. It does no DPoP and no ReBIT crypto: those are between the enclave and
the AA. A green run proves the app does its steps; it proves nothing about an enclave, a quote,
an AA or a FIP.

**No hardware verifier in this build.** `EvidenceVerifier` is the seam; `unavailableVerifier` is
what the HTTPS path gets, so over HTTPS the app refuses every enclave by name. vTPM and TDX
quote verification on the device (what Octic's `airlock verify-evidence` does on a computer) is
Saafe's port or a library Octic provides. "AA backend session API URL" switches to
`src/selfuse/http.ts`, a contract **no backend implements yet**; on that path the AA is still the
in-app mock.

## Transport — read before using queue mode

Queue mode has the phone call Pub/Sub and KMS directly with a pasted OAuth token.
That is a **development affordance**, not the production shape:

- The slot's `queue_requester_member` is one identity with encrypt-on-request-KEK
  and decrypt-on-reply-KEK. Giving that to every handset is wrong; you cannot IAM
  per customer.
- The reply subscription is shared per slot, so every phone would see every
  phone's reply attributes (jobId, outcome) — metadata, but real.
- Production shape per `PFM-DESIGN.md` §6 and ADR-006 option D: the FIU backend
  holds the requester identity, authenticates the app, and relays. The app keeps
  its VP (verified inside the enclave, not by the relay) and its sealed reply
  (unreadable by the relay). The client side of that is `src/transport/relay.ts`; the mock backend it talks to is Sahamati's and is not part of this kit.

## Airlock mode (FIU backend → Airlock)

Choose "FIU backend (Airlock)". The app builds no VP and sends no `replyTo`: it asks the backend to start a run, polls
(`src/transport/airlockRuns.ts`), then shows the insights and an evidence panel (run id, agent digest, consent, receipt
timeline, chain download). It holds no Airlock secret. The reply is opened by the backend, so it is **not** end-to-end
sealed to this device in this mode, and the UI says so. The agent's JSON shape is the agent builder's: the PFM shape is
rendered when it matches, otherwise raw JSON. No "verified" badge is shown (see the Airlock-mode notes in Sahamati's backend, not in this kit).

## Not done / unverified

- **Enclave side.** The PFM worker today accepts schema-1 (`consent` + `records`)
  and ignores `vp`. Schema-2 verification (ADR-004 Phase 4) and in-enclave AA
  fetch are separate work; queue mode against the current worker will be refused.
  The mock enclave is **not** the real verifier (one in-memory trust anchor, no
  revocation/status lists, no role checks, no provenance).
- **Credential issuance.** Where the agent and consent VCs come from is open
  (ADR-004 Phase 1/3 not built). The app imports a pasted bundle; mock mode mints
  synthetic ones.
- **Reply provenance** is `null` until the enclave emits it; the UI says "none".
- **Hardening:** keys are non-extractable but live in the app sandbox, not
  Keystore/StrongBox. A small Kotlin Tauri plugin (sign + ECDH in Keystore) is the
  next step; `KeyStore` in `src/lib/keys.ts` is the seam. No biometric gate, no
  Play Integrity / app attestation, no screenshot blocking, no certificate pinning.
- **CORS from the webview** to `pubsub.googleapis.com` / `cloudkms.googleapis.com`
  is not verified on a device. If blocked, route the two fetches through
  `tauri-plugin-http`.
- A debug APK builds (`tauri android build --debug --apk --target aarch64`), but it has not been installed or run on an
  emulator or handset.
