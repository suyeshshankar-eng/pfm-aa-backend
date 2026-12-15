# Attested self-use PFM: integration guide for the Saafe app

**Audience:** Saafe engineering (Kotlin) · **Issued:** 2026-12-15 · **Scope:** proof of concept, sandbox, synthetic data only

This guide tells Saafe's mobile, backend and AA teams what to build so that a customer's own financial information is analysed in an attested confidential VM run by Airlock, with the app checking the enclave first and only the app able to open the result. It comes with an integration kit: a runnable reference client, conformance test vectors, a session API spec and a Kotlin skeleton. Work through "Work packages" below.

Status in one line: the design departs from ReBIT §5.3 (on-device keys and decryption) and follows Sahamati's draft proposal for a new sub-point, so it is for testing with synthetic data and is not permitted in production today. No device, AA server or FIP has yet taken part in a self-use access.

## What you are building

Three pieces on Saafe's side, and one that Octic provides.

| Piece | Owner | What it does |
|---|---|---|
| The app | Saafe mobile | Opens a session, verifies the enclave's bundle, asks the customer to confirm, creates the consent, asks the AA to bind the enclave's device key, hands both to the run, and opens the sealed result on the device |
| The session API | Saafe backend | Holds the Airlock client credential. Starts the Airlock run, relays the enclave's bundle and attestation to the app unchanged, passes on the consent id and binding, returns the sealed output it cannot open |
| The binding and customer-side API | Saafe AA server | Issues a short-lived binding for the enclave's device key and one consent, then serves the enclave's consent and data requests as that bound device |
| The enclave | Octic (Airlock) | Runs the PFM agent in a confidential VM, in Airlock's `self_use` run mode (Octic ADR 0041). Makes the data-fetch key and a device key in memory and seals the answer to the app's reply key |

In this design the enclave acts as the customer's AA-client device for one access. The app never makes the FI request and never handles financial information in any form.

## The flow

| Step | Who | What |
|---|---|---|
| 1 | Customer | Taps Analyse |
| 2 | App to backend | Opens a self-use session, sending the app's X25519 reply key. The backend starts an Airlock run in mode `self_use` with that key |
| 3 | Enclave | Makes, in memory, the ReBIT fetch key (`fi_dh_key`) and a P-256 device key, and builds the session bundle: both keys, the reply key, the KeyMaterial nonce and expiry (30 minutes), the run id and the agent manifest digest. The evidence nonce is the lowercase hex SHA-256 of the bundle in RFC 8785 form |
| 4 | Backend to app | The bundle and the raw attestation, unchanged |
| 5 | App | Verifies on the device (see "Verifying the enclave") |
| 6 | Customer | Sees what was verified, then continues or stops |
| 7 | App | Creates the self-use consent (purpose 102), which the customer approves as today |
| 8 | App to Saafe AA | Asks the AA to bind the enclave's device key to this customer and consent, sending the consent id plus the bundle and attestation it verified. The AA checks the attestation against the bundle's nonce itself and returns a binding: a short-lived signed token |
| 9 | App to backend | Hands in the consent id and the binding. The backend passes them to the run with a signed request |
| 10 | Enclave | Checks the binding (Saafe's key, this run, this device key, not expired) and the consent artefact (signed by Saafe, purpose 102, DataLife at most 7 days, valid now). Refuses before any fetch if either fails |
| 11 | Enclave to Saafe AA to bank | Fetches the consent and the data as the bound device. Every call carries the binding and a DPoP proof by the device key, and the FI request's `KeyMaterial` is `fi_dh_key` |
| 12 | Enclave | Decrypts the data and runs the agent pinned by the manifest digest |
| 13 | Enclave | Seals the answer to the bundle's reply key. Keys are zeroised and the vault wiped |
| 14 | App | Opens the envelope with its session key and fetches the access record |

The app asks the AA for no consent and no binding until step 5 has passed and the customer has confirmed at step 6.

## Work packages

Five packages finish the integration. Each lists what it needs and how to know it is done. Package A needs nothing from anyone else, so start there.

**Package A: the app (Saafe mobile).**

1. Port the protocol code (see "Porting to Kotlin") into the skeleton and make `kotlin/SelfUse.kt` build.
2. Pass the conformance vectors. For the PoC these are 01 (bundle nonce), 05 (binding), 06 (reply envelope) and 07 (hardware-check bypass). Vectors 02 to 04 apply when the device verifier ships.
3. Implement `SelfUseAa` on Saafe's self-use consent code (purpose 102, DataLife at most 7 days).
4. Build the confirmation screen with every field of the verified summary.
5. Store the sealed result, the verification record, the consent id and the access record, and delete them 7 days after the fetch.

Done when vectors 01, 05, 06 and 07 pass in the app's test suite, and each case in the reference's `tests/attested.test.ts` has a Kotlin equivalent that passes.

**Package B: the backend (Saafe).** Needs from Octic: the Airlock client credential, the organisation's `self_use` run mode, and the PFM agent's workload id and version.

1. Implement the four routes in `spec/session-api.openapi.yaml` over the Airlock calls in "The session API".
2. Relay `bundle` and `attestation` unchanged, return the sealed output unopened, and pass Airlock refusals on by name.
3. Never treat Airlock's `verdict` as the device's verification.

Done when, in the sandbox: `POST /sessions` returns the bundle and attestation byte for byte as Airlock's `GET /v1/runs/<id>/evidence` gave them; hand-in is accepted and `/output` returns the sealed envelope unchanged; and each refusal listed below surfaces by name. The reference client pointed at your backend reaches the confirmation step only once a device verifier exists, so before that it stops at `evidence`, which is correct.

**Package C: the AA server (Saafe).** Needs from Octic: the agent manifest fields `selfUseBindingKey` and `consentSigner` set to Saafe's public keys, and Airlock's stand-in (`POST /sandbox/bindings`) as the behavioural reference.

1. Issue the binding (see "The binding and the customer-side API"): verify the attestation against the bundle's nonce, take the device key and run from the bundle, sign with ES256 and type `airlock-binding+jwt`, valid at most 300 seconds.
2. Serve the bound device: consent and data requests that carry `Authorization: Binding` and a DPoP proof. Sign responses as today.
3. Accept the `X25519` KeyMaterial curve, which Airlock sends and which the AA and FIPs must accept before a real fetch.

Done when vector 05 accepts what your AA issues (check the header and claims against it) and an enclave run in the sandbox reaches `fi.received`.

**Package D: the device evidence verifier (later build).** The PoC bypasses it, so nothing blocks A to C and E. Needs from Octic: its Go verifier (`attest/confidentialvm_verify.go`) built for Android with gomobile, or the specification to port, and the trust roots and node images Airlock publishes.

1. Implement `EvidenceVerifier`: the vTPM quote against the cloud provider's root, the TDX quote against Intel's root, the event log replayed to the measurements, and the nonce read from the quote.
2. Fetch the approved list per session and keep the production debug rule.

Done when a real sandbox attestation verifies on a device and yields the measurements the approved list names, and a tampered one is refused as `evidence` or `nonce-mismatch`. Until then the PoC build skips this check (see "The PoC bypass").

**Package E: end to end in the sandbox.** Needs A to C (and D in the later build), the organisation's sandbox VM, a sandbox consent and synthetic data. Run the 14 steps once from a device or emulator. Keep the chain export (`GET /v1/runs/<id>/chain`) and check its receipts, from `enclave.attested` to `data.deleted`, with `output.released` showing `destination` = `device`.

Done when the app shows the insights, the access record lists the receipts, and the chain verifies with `airlock verify-note`. When package A passes, send Sahamati the vector results, and after E the chain export so the receipts and nonce can be compared.

## The app

### Interfaces

```kotlin
interface SelfUseAa {
    suspend fun createConsent(purposeCode: String): String   // consent id, once the customer approves
    suspend fun bind(consentId: String, bundle: JsonObject, attestation: JsonObject): String // the binding, compact JWS
}
suspend fun confirm(verified: VerifiedAttestation): Boolean
```

`createConsent` is Saafe's existing self-use consent code with purpose code `102` (CT019, Self Use Financial Information) and DataLife at most 7 days. `bind` is the new call. Pass the bundle and attestation exactly as the app verified them, because the AA takes the device key and the run from the bundle and never from anything else the caller says: the binding authorises whoever holds that device key.

The app must not make the FI request, generate a fetch key, or call `bind` before the checks passed and the customer confirmed.

### Verifying the enclave

The app checks the evidence itself. It does not rely on Airlock's `verdict`, on a token issued by a third party, or on Saafe's backend having checked anything. The checks run in this order, and each has a named failure the UI shows:

| Check | Failure |
|---|---|
| The bundle is well formed: `airlock.attestation.v1`, run id, manifest digest, `fi_dh_key` and all four self-use fields | `bundle` |
| The bundle's `reply_key` is this device's | `reply-key` |
| `fi_key_expiry` is in the future, so there is time to bind and fetch | `fetch-key-expired` |
| The hardware evidence verifies against the roots | `evidence` |
| The evidence nonce equals hex(SHA-256(JCS(bundle))) | `nonce-mismatch` |
| The TD is not in debug mode (production policy) | `debug-build` |
| The measured agent digest equals the bundle's `manifest_digest` | `agent-mismatch` |
| The approved list verifies against the key-list signer, with type `airlock-approved+jwt` | `list-signature` |
| The measured node image (UKI digest) and agent digest are a pair on that list | `image-not-approved` |

### The confirmation screen

Show the customer that processing takes place outside the device and what was verified: run id, node image, agent manifest digest, platform, debug state, the thumbprint of the device key they are about to authorise and until when (`fi_key_expiry`), that the device's own reply key is in the evidence, and which verifier checked it. Return their decision. Nothing is requested from the AA before it returns true.

### Device keys

| Key | Type | Use | Where |
|---|---|---|---|
| Session reply key | X25519 | Committed to the bundle at step 2 and used to open the reply at step 14 | Made and kept on the device. Whether Android Keystore can hold an X25519 agreement key is not verified, so use Tink in the app sandbox as the fallback |
| Vault key | P-256 ECDH | Seals the stored result on disk | Android Keystore |

The session key is long-lived, one per installation, and "forget this device" replaces it. The enclave's device key and fetch key belong to the enclave and die with the run.

### The PoC bypass

The device-side hardware check (package D) is a later build. For the PoC the app is built with a flag that skips it:

```
VITE_POC_SKIP_HARDWARE_CHECK=true bunx tauri android build --apk --target aarch64
```

In Kotlin, use a `BuildConfig` field that is `false` in release builds and is read where the policy is made. With the bypass on, only the first three checks in the table run (bundle form, reply key, fetch-key expiry) plus a requirement that `environment` is `sandbox`. The hardware, nonce, debug, agent and approved-image checks do not run, because each depends on the evidence. The confirmation screen says in plain words that the hardware evidence was not verified, and the result is stored with `hardwareVerified = false`. The AA still verifies the attestation before it issues a binding, so a forged bundle gets no binding. There is no setting in the running app that turns the bypass on. A production build must not set the flag. Vector 07 covers this mode.

## The session API

The app talks to Saafe's backend and never to Airlock. All calls are outbound from the phone. The full spec is `spec/session-api.openapi.yaml`.

```
POST {base}/v1/selfuse/sessions                { replyKey }               -> { sessionId, bundle, attestation }
POST {base}/v1/selfuse/sessions/{id}/binding   { consentId, binding }     -> 202
GET  {base}/v1/selfuse/sessions/{id}/output                               -> { suite, enc, ct } | 202 while running
GET  {base}/v1/selfuse/sessions/{id}/record                               -> access record
```

`replyKey` is a JWK: `{ "kty": "OKP", "crv": "X25519", "x": "<base64url, 32 bytes>" }`. `bundle` and `attestation` must reach the app unchanged, because the app verifies them. The backend cannot open the output and must not try.

| Session API call | Airlock calls behind it |
|---|---|
| `POST /sessions` | `POST /v1/workloads/<id>/runs` with `environment`, `request: { source: "rebit", rebitServerId }`, `replyKey` (the JWK) and no consent id. Poll the dispatch and find the run. Poll `GET /v1/runs/<id>/evidence` until the session is attested, then return its `bundle` and `attestation` (`{ mode, token }`) unchanged, with the run id |
| `POST /sessions/{id}/binding` | `PUT /v1/runs/<id>/self-use` with `{ consentId, binding }` (204), then `PUT /v1/runs/<id>/request` with the signed request. A self-use manifest requires one |
| `GET /sessions/{id}/output` | `GET /v1/runs/<id>/output` when the run ends: the envelope Airlock sealed to the device, returned as is |
| `GET /sessions/{id}/record` | `GET /v1/runs/<id>/chain`: receipts and the reply note. No financial information |

Saafe's backend holds the Airlock client credential (Octic's guide, step 3, "A system for your backend"). The organisation's run mode is `self_use`, set by Octic. Refusals the backend should pass on by name:

| Airlock answer | Meaning |
|---|---|
| 400 `RUN_MODE_REQUEST_MISMATCH`, `reply_key_required` | Start run had no reply key |
| 400 `RUN_MODE_REQUEST_MISMATCH`, `plaintext_consent` | Start run named a consent id. A self-use run takes it at hand-in |
| 400 `RUN_MODE_REQUEST_MISMATCH`, `self_use_needs_org_vm` | The organisation has no org VM for this environment |
| 409 `SELF_USE_HAND_IN_EXISTS` | A second hand-in for the run |
| 409 `RUN_NOT_OPEN` | The session expired. Start a new one |
| `binding.refused` in the chain | The binding failed a check. Nothing was fetched |

## The binding and the customer-side API

This is the part Airlock most needs Saafe to specify. Airlock's stand-in is described here so you can build against it.

**Issue a binding.** On the app's request (step 8), for a consent the customer owns and has approved:

1. Verify the run's attestation against the bundle's nonce, as Airlock's own verifier does (`airlock verify-evidence`, with the node images and trust roots Airlock publishes).
2. Sign a binding naming the bundle's `device_key_jkt`, the consent and the bundle's `run_id`, valid at most 5 minutes, with a P-256 key whose public JWK goes in the agent's manifest as `selfUseBindingKey`.

Airlock's stand-in is `POST /sandbox/bindings` with `{ consentId, evidence: { bundle, attestation } }` returning `{ binding }`, valid 4 minutes.

**Serve the bound device.** Accept the consent fetch and the data request, in the ReBIT shapes, from a caller that presents the binding and a DPoP proof by the key it names, instead of an FIU entity token. Airlock's stand-in and its test mock use the headers `Authorization: Binding <jws>` and `DPoP: <proof>` on every call. Sign responses as today (`x-jws-signature`), and the enclave checks them against the manifest's `consentSigner`. The consent artefact is signed by Saafe as for any consent.

## Wire formats

**Session bundle.** The evidence is taken over its RFC 8785 form. Airlock's fixture is `contract/fixtures/exchange/bundle-self-use.json`, and your code must reproduce its nonce byte for byte (vector 01).

```json
{
  "airlock.bundle": "airlock.attestation.v1",
  "run_id": "<32 hex>",
  "manifest_digest": "sha256:<64 hex>",
  "environment": "sandbox | production",
  "enc_key":   { "kty": "OKP", "crv": "X25519",  "x": "<base64url>" },
  "sig_key":   { "kty": "OKP", "crv": "Ed25519", "x": "<base64url>" },
  "fi_dh_key": { "kty": "OKP", "crv": "X25519",  "x": "<base64url>" },
  "fi_key_nonce": "<base64, 32 bytes>",
  "fi_key_expiry": "<RFC 3339>",
  "device_key_jkt": "<RFC 7638 thumbprint of the P-256 device key>",
  "reply_key": { "kty": "OKP", "crv": "X25519", "x": "<base64url, the device's>" }
}
```

The nonce in the evidence is `hex(SHA-256(JCS(bundle)))` in lowercase. Reject a bundle that has some but not all of the four self-use fields.

**Binding** (Airlock stand-in). A compact JWS with header `{ "alg": "ES256", "typ": "airlock-binding+jwt" }`, signed by Saafe's binding key (`selfUseBindingKey` in the manifest):

```json
{ "cnf": { "jkt": "<device_key_jkt>" }, "consent_id": "<consent id>", "run_id": "<run_id>", "iat": 1765260000, "exp": 1765260300 }
```

`exp` is at most 300 seconds after `iat`. The enclave refuses with `binding_malformed`, `binding_signature`, `binding_run`, `binding_key`, `binding_expired` or `binding_consent`.

**DPoP proof** (RFC 9449), on every call the enclave makes to the AA: ES256 by the device key, header `typ: dpop+jwt` with the public `jwk`, and claims `htm`, `htu`, `iat`, `jti`. There is no `ath` yet.

**Approved list.** `GET /.well-known/airlock-approved.json` returns `{ "jws": "<compact JWS>" }` with header `{ "alg": "ES256", "kid", "typ": "airlock-approved+jwt" }`, verified under the deployment's key-list root. The payload:

```json
{
  "schema": "airlock.approved.v1",
  "issued_at": "<RFC 3339>",
  "pairs": [ { "node_image": "<GCE image name>", "uki_digest": "<digest>", "agent_manifest_digest": "sha256:<64 hex>" } ]
}
```

Match the measured UKI digest and agent digest. `node_image` is for display.

**Reply envelope.** `{ "suite": "HPKE-base/X25519-HKDF-SHA256/HKDF-SHA256/ChaCha20Poly1305", "enc": "<base64url>", "ct": "<base64url>" }`, HPKE base mode with no AAD and info `airlock.reply.v1|<run_id>|<manifest_digest>`. The HPKE input is `enc` followed by `ct`. `airlock open` opens it with the same key and info.

**Answer.** The agent's JSON. The PFM Categorisation Agent returns:

```json
{
  "transactions": [ { "date": "YYYY-MM-DD", "amount": -1234.5, "narration": "...", "category": "FOOD" } ],
  "summary": { "total_income": 0, "total_spend": 0, "net_cashflow": 0, "top_categories": [ { "category": "FOOD", "amount": 0 } ] }
}
```

Categories are INCOME, RENT, EMI_LOAN, FOOD, UTILITY, TRANSFER_INTERNAL, SHOPPING, HEALTH, TRAVEL, ENTERTAINMENT, FEES_CHARGES and OTHER. The reference app renders this shape and shows anything else raw.

**Access record.** `{ runId, at, ukiDigest, agentManifestDigest, consentId, receipts: [ { type, at } ] }`, built by the backend from the chain, with `consentId` taken from `binding.verified`. The receipts of a self-use run include `enclave.attested` (`run.mode` = `self_use`), `request.verified`, `binding.verified`, `consent.fetched`, `consent.verified`, `fi.requested`, `fi.received`, `consent.applied`, `input.decrypted`, `workload.started`, `output.released` (`destination` = `device`) and `data.deleted`.

**Stored on the device.** The envelope, the verification record, the consent id, the fetch time and the access record, deleted 7 days after the fetch.

## The kit

| Path | What it is |
|---|---|
| `docs/saafe-pfm-app-integration.md` | This guide |
| `spec/session-api.openapi.yaml` | The four session API routes |
| `kotlin/SelfUse.kt` | A Kotlin skeleton of the app side: models, the three interfaces, the flow and the order of checks. Not compiled by Sahamati |
| `reference-client/` | The TypeScript reference client (Tauri 2 Android shell): the flow in `src/selfuse/`, an in-process mock enclave and AA in `src/mock/attestedEnclave.ts`, acceptance tests in `tests/` |
| `reference-client/vectors/` | Conformance vectors 01 to 07: bundle nonce, a verified session, seven refusals by name, the approved list, the binding, the reply envelope and the PoC bypass. All keys are throwaway and all values synthetic |

Run the reference with `bun install`, then `bun test` for the in-process suite (it replays the vectors) and `bun run dev` for a browser tab that opens on the in-app mock enclave. `bun scripts/make-vectors.ts` regenerates the vectors if you change the reference. The app refuses records that are not marked synthetic.

### Porting to Kotlin

| Reference file | What to port | Suggested library |
|---|---|---|
| `src/selfuse/bundle.ts` | Bundle types and the JCS nonce | An RFC 8785 canonicaliser such as `java-json-canonicalization`, and SHA-256 from the JDK |
| `src/selfuse/evidence.ts` | The policy, the checks and the approved-list JWS | Nimbus JOSE+JWT for ES256 JWS |
| `src/selfuse/hpke.ts` | Envelope open and X25519 keys | Tink HPKE: DHKEM X25519-HKDF-SHA256, HKDF-SHA256, ChaCha20-Poly1305 |
| `src/selfuse/attested.ts` | The flow and its interfaces | Coroutines |
| `src/selfuse/answer.ts` | Answer normalisation | kotlinx.serialization |
| `src/selfuse/http.ts` | The session API client | OkHttp or Ktor |

Translate the acceptance tests in `tests/attested.test.ts` one to one, and drive them with the vectors. Byte-for-byte agreement on the nonce and a successful open of the envelope are what show the port is correct. Keep the trust material (the key-list root and the hardware roots the verifier needs) in configuration and fetch the approved list per session.

## Open items to confirm

| Item | Status |
|---|---|
| Saafe's binding: format, signing key, customer approval step, lifetime, and how Saafe verifies the evidence before binding | Airlock's stand-in is used until Saafe specifies its own |
| Saafe's customer-side API and how a bound device proves possession | Stand-in: ReBIT shapes, `Authorization: Binding` and DPoP |
| The KeyMaterial curve the AA and FIPs accept | Airlock sends `X25519` (PEM SPKI) and refuses `Curve25519`. The AA and FIPs must accept it before a real fetch |
| What the consent artefact's data consumer holds for self-use | To settle with the AA. Airlock does not check it yet |
| Airlock refusing a self-use version without `selfUseBindingKey` and `consentSigner` at promotion | Not yet. Today such a version is promoted and every run refuses at start |
| A device-side TDX and vTPM verifier | A later build (package D) |
| Whether Android Keystore can hold an X25519 agreement key | Not verified |
| Whether a result on the device inherits the 7-day data life of the raw data | Not stated in CT019. The reference deletes it after 7 days |
| Who operates the enclave's organisation | Open. CC035 and RBI AA Directions para 14(6) and 14(8) bear on whether Saafe, Octic or a third party runs it |
| The reply note carrying the consent id and the binding digest | Not yet. The chain has `binding.verified` with the consent id |

## References

- Briefing, PFM self-use with attested processing, draft 2026-12-07, prepared for Saafe.
- Octic, Getting started as an FIU (Airlock): run modes, reply key, your system calls Airlock, receipts, and verifying a run yourself.
- Octic Airlock ADR 0041, Self-use runs, and plan 066.
- Sahamati, draft proposal on attested processing for self-use, draft of 2026-11-27.
- Sahamati fair-use template CT019 (purpose 102).
- ReBIT customer-protection standard v1.0.0, §5.3.
