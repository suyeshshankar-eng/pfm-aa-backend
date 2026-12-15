# Integrating attested self-use PFM into the Saafe AA client

**Audience:** Saafe engineering, Kotlin (Ecosystem) · **Issued:** 2026-12-15 · **Status:** design only, not permitted today · **Data:** synthetic only

This guide goes with the briefing *PFM self-use with attested processing* (draft,
2026-12-07, prepared for Saafe) and Octic's *Getting started as an FIU* for the
Airlock platform. It says what Saafe's mobile app, Saafe's backend and Saafe's AA
server have to add so that a customer's own financial information can be analysed in
an attested confidential VM instead of on the phone, with the app verifying the enclave
first and only the app able to open the result.

Airlock's `self_use` run mode (Octic ADR 0041, plan 066) is the platform side of this
design. The enclave acts as the customer's AA-client device for one access: Saafe's AA
*binds* the enclave's device key to the customer and one consent, and the enclave fetches
through Saafe's AA under that binding.

The reference implementation is the `reference-client/` folder of the integration kit this
guide ships in, TypeScript. Saafe builds in Kotlin, so the TypeScript is the executable
specification and the acceptance tests, not code to ship. Where it and Airlock's contract
fixtures ever disagree, the fixtures are right.

**Scope of the proof of concept.** In the PoC build the app does not verify the enclave's
hardware evidence (the vTPM and TDX quotes). That check is package D in section 9 and
arrives in a later build. The PoC uses an explicit, labelled bypass (section 3.4), accepted
for sandbox bundles only, with synthetic data. Everything else in the flow is built as
described, including the AA's own check of the attestation before it binds.

Read first:

- The ReBIT customer-protection standard (v1.0.0, §5.3(i)(e) and (f)) requires self-use
  keys to be generated on the device and the data to be decrypted on the device only.
  Sahamati CC048 bars processing on AA servers. RBI AA Directions 2025 para 14(5), 14(6)
  and 14(8) also bear on this. The design departs from §5.3: the fetch key is made, and
  the data decrypted, in the enclave. It follows Sahamati's draft proposal for a new
  sub-point under §5.3; until that is accepted, this is a design to review and test with
  synthetic data, not a feature to ship.
- No device, AA server or FIP has taken part in a self-use access. Airlock's self-use run
  has run only against its own mock AA (`rebittest`), in a laptop pass on 2026-12-09; the
  dev deployment's sandbox AA does not bind yet. The reference app has run only against
  its in-process mock enclave and AA.
- The binding and the AA's customer-side API in this guide are **Airlock's stand-in**.
  Saafe owns both; once Saafe specifies its own, Airlock replaces the stand-in.

## 1. What exists today, and what the design adds

**Today.** A PFM enclave runs on the Sahamati Airlock deployment: the PFM Categorisation
Agent (v3, a small classifier distilled from Gemma, numpy at runtime, 74 MB image), run
mode `fiu` (called `data_fetch` before Airlock's run-mode rename; old chains still say
`data_fetch` and read as `fiu`), image source `own`, purpose code 103 against the sandbox
mock AA. In that mode the orchestrator fetches and decrypts the data with the FIU's
credentials, masks identifiers, the agent reads it and posts a plain answer, and the
orchestrator seals the answer to the organisation's reply key, which the backend holds.
The answer is `{ transactions[], summary }` (section 6).

That is the path Saafe can connect to now. It is not self-use: there is an FIU, the
orchestrator sees plaintext, and the reply is not sealed to the device.

**Self-use** (`self_use` run mode):

| | `fiu` | `self_use` |
|---|---|---|
| Whose access | The FIU's, under its entity credentials | The customer's own, purpose 102 (CT019) |
| Who fetches from the AA | The orchestrator, as the FIU | The orchestrator, as the customer's device, under a binding Saafe issued for this run and one consent |
| The fetch key (ReBIT `KeyMaterial`) | Made in the run | Made in the run, its nonce and expiry in the attested bundle |
| What the device verifies | Nothing | The raw vTPM and TDX evidence over the bundle, against roots and a signed approved list |
| Who can open the reply | The organisation's reply key | Only the device whose X25519 reply key is in the bundle; Airlock refuses to return it any other way |
| The agent's network | As the manifest names | None, whatever the manifest names |

What is the same in both: the orchestrator holds plaintext. It has to, to strip PII
from the input before the agent reads it and from the output before it leaves. PII is
stripped at two layers: in the AA's response, and by Airlock's PII stripper in the
enclave (section 5). The agent never holds an AA credential. Keys are zeroised and the vault wiped after each
run; core dumps are off on the node image. Self-use runs only on an organisation's own
VMs (sandbox and production), never on per-run VMs.

## 2. The flow

| Step | Who | What |
|---|---|---|
| 1 | Customer | Taps Analyse |
| 2 | App → backend | Opens a self-use session, sending its X25519 reply key. The backend starts an Airlock run with mode `self_use` and that reply key |
| 3 | Enclave | Makes, in memory, the ReBIT fetch key (`fi_dh_key`) and a P-256 **device key**, and builds the session bundle: both, the reply key, the KeyMaterial nonce and expiry (30 minutes), the run id, the agent manifest digest. Evidence nonce = SHA-256 of the bundle in RFC 8785 form, lowercase hex |
| 4 | Backend → app | The bundle and the raw evidence, unchanged |
| 5 | App | Verifies on the device (table below) |
| 6 | Customer | Sees what was verified; Continue or Stop |
| 7 | App | Creates the self-use consent (purpose 102), which the customer approves as today |
| 8 | App → Saafe AA | Asks Saafe to **bind** the enclave's device key to this customer and this consent, sending the consent id and the bundle and attestation it verified. Saafe checks the attestation against the bundle's nonce itself, does whatever customer approval it requires, and returns the binding for the device key and run the bundle names: a short-lived signed token (section 6) |
| 9 | App → backend | Hands in the consent id and the binding. The backend passes them to the run with a signed request |
| 10 | Enclave | Checks the binding (Saafe's key, this run, this device key, not expired) and the consent artefact (signed by Saafe, purpose 102, DataLife at most 7 days, valid now). Refuses before any fetch if either fails |
| 11 | Enclave → Saafe AA → bank | Fetches the consent and the FI as the bound device: every call carries the binding and a DPoP proof by the device key; the FI request's `KeyMaterial` is `fi_dh_key` |
| 12 | Enclave | Decrypts, masks PII, runs the agent pinned by the manifest digest, masks PII in its answer |
| 13 | Enclave | Seals the answer to the bundle's reply key; keys zeroised, vault wiped |
| 14 | App | Opens the envelope with its session key; fetches the access record |

The app never makes the FI request and never handles financial information in any form.
The binding (step 8) is the one new thing Saafe's AA server has to provide.

Step 5 is the one that matters most. The app asks Saafe for no consent and no binding
unless all of these hold, and each has a named failure the UI shows:

| Check | Failure |
|---|---|
| The bundle is well formed: `airlock.attestation.v1`, run id, manifest digest, `fi_dh_key`, and all four self-use fields | `bundle` |
| The bundle's `reply_key` is this device's | `reply-key` |
| `fi_key_expiry` is in the future (there is time to bind and fetch) | `fetch-key-expired` |
| The hardware evidence verifies against the roots | `evidence` |
| The evidence nonce equals hex(SHA-256(JCS(bundle))) | `nonce-mismatch` |
| The TD is not in debug mode (production policy) | `debug-build` |
| The measured agent digest equals the bundle's `manifest_digest` | `agent-mismatch` |
| The approved list verifies against the key-list signer, with typ `airlock-approved+jwt` | `list-signature` |
| The measured node image (UKI digest) and agent digest are a pair on that list | `image-not-approved` |

The device checks the evidence itself. It does not rely on Airlock's `verdict`, a token
issued by a third party, or Saafe's backend having checked anything.

**PoC build.** With the bypass on (the app built with `VITE_POC_SKIP_HARDWARE_CHECK=true`, which sets `hardwareCheck = skip-poc`), only the first three checks
run (bundle form, reply key, fetch-key expiry), plus a requirement that `environment` is
`sandbox`. The hardware, nonce, debug, agent and approved-image checks do not run, because
each depends on the evidence. The confirmation screen says so in plain words and the result
is recorded with `hardwareVerified = false`. Saafe's AA still verifies the attestation
before it issues a binding (section 4.2), so a forged bundle gets no binding. Vector 07
covers this mode.

## 3. What Saafe's app supplies

### 3.1 The binding request (steps 7 and 8)

```kotlin
interface SelfUseAa {
    suspend fun createConsent(purposeCode: String): String   // consent id, once the customer approves
    suspend fun bind(consentId: String, bundle: JsonObject, attestation: JsonObject): String // the binding, compact JWS
}
```

`createConsent` is Saafe's existing self-use consent code; `purposeCode` is `102`
(CT019, Self Use Financial Information), with DataLife at most 7 days. `bind` is the
new call (section 4.2). Pass the bundle and attestation exactly as the app verified them at step 5.
The AA takes the device key and the run from the bundle, never from anything else the
caller says: the binding authorises whoever holds that device key.

What the app must not do: make the FI request, generate a fetch key, or call `bind`
before step 5 passed and the customer confirmed.

### 3.2 The confirmation step (step 6)

```kotlin
suspend fun confirm(verified: VerifiedAttestation): Boolean
```

Show the customer that processing will take place outside the device and what was
verified: run id, node image, agent manifest digest, platform, debug state, the device
key thumbprint they are about to authorise and until when (`fi_key_expiry`), that the
device's own reply key is in the evidence, and which verifier checked it. Return their
decision. Nothing is requested from the AA before this returns true.

### 3.3 The enclave client (steps 2, 9, 14)

The app talks to Saafe's backend, never to Airlock. All calls are outbound:

```
POST {base}/v1/selfuse/sessions                { replyKey }               → { sessionId, bundle, attestation }
POST {base}/v1/selfuse/sessions/{id}/binding   { consentId, binding }     → 202
GET  {base}/v1/selfuse/sessions/{id}/output                               → { suite, enc, ct } | 202 while running
GET  {base}/v1/selfuse/sessions/{id}/record                               → access record
```

`replyKey` is a JWK, `{ "kty": "OKP", "crv": "X25519", "x": "<base64url, 32 bytes>" }`.
`bundle` and `attestation` must reach the app unchanged: the app verifies them. The
backend cannot open the output and must not try.

### 3.4 The evidence verifier (step 5)

```kotlin
interface EvidenceVerifier {
    suspend fun verify(attestation: JsonElement, roots: TrustRoots): Measurements
}
data class Measurements(val nonce: String, val ukiDigest: String, val agentManifestDigest: String, val debug: Boolean, val platform: String?)
```

In the PoC build this is not implemented, and the bypass above stands in for it. It is not
implemented anywhere for a phone yet. It has to do what Octic's
`airlock seal` does on an FIU's machine: the vTPM quote against the cloud provider's
root, the TDX quote against Intel's root, the event log replayed to the measurements,
the nonce read from the quote. Octic plans to offer its Go verifier
(`attest/confidentialvm_verify.go`) built for Android with gomobile; Saafe may port it
instead (section 8). Without the verifier and without the bypass, the app refuses every real enclave by name.

The remaining checks (nonce over the bundle, approved list, reply key, expiry, debug)
are small; port them from the reference.

### 3.5 Device keys

| Key | Type | Use | Where |
|---|---|---|---|
| Session reply key | X25519 | Committed to the bundle at step 2; opens the reply at step 14 | Made and kept on the device. Whether Android Keystore can hold an X25519 agreement key is not verified; Tink in the app sandbox is the fallback |
| Vault key | P-256 ECDH | Seals the stored result on disk | Android Keystore |

The session key is long-lived per device (one per installation, replaced by "forget
this device"). The device key and the fetch key are the enclave's and die with the run.

## 4. What Saafe's servers do

### 4.1 The backend: the Airlock "system"

Saafe's backend holds the Airlock client credential (Octic guide, step 3, "A system for
your backend"). The organisation's run mode is `self_use`, set by Octic.

| Session API call | Airlock calls behind it |
|---|---|
| `POST /sessions { replyKey }` | `POST /v1/workloads/<id>/runs` with `environment`, `request: { source: "rebit", rebitServerId }`, `replyKey` (the JWK) and no consent id. Poll the dispatch, find the run. Poll `GET /v1/runs/<id>/evidence` until the session is attested; return its `bundle` and `attestation` (`{ mode, token }`) unchanged, with the run id |
| `POST /sessions/{id}/binding { consentId, binding }` | `PUT /v1/runs/<id>/self-use` with `{ consentId, binding }` (204), then `PUT /v1/runs/<id>/request` with the signed request; a self-use manifest requires one |
| `GET /sessions/{id}/output` | `GET /v1/runs/<id>/output` when the run ends: the envelope Airlock sealed to the device, returned as is |
| `GET /sessions/{id}/record` | `GET /v1/runs/<id>/chain`: receipts and the reply note; no financial information |

Refusals the backend should pass on by name:

| Airlock answer | Meaning |
|---|---|
| 400 `RUN_MODE_REQUEST_MISMATCH`, `reply_key_required` | Start run had no reply key |
| 400 `RUN_MODE_REQUEST_MISMATCH`, `plaintext_consent` | Start run named a consent id; a self-use run takes it at hand-in |
| 400 `RUN_MODE_REQUEST_MISMATCH`, `self_use_needs_org_vm` | The organisation has no org VM for this environment |
| 409 `SELF_USE_HAND_IN_EXISTS` | A second hand-in for the run |
| 409 `RUN_NOT_OPEN` | The session expired; start a new one |
| `binding.refused` in the chain | The binding failed a check (section 6); nothing was fetched |

The backend does not see the device's verification, and must not treat Airlock's
`verdict` as it.

### 4.2 The AA server: the binding and the customer-side API

This is work on Saafe's AA server, and the part Airlock most needs Saafe to specify.

1. **Issue a binding.** On the app's request (step 8), for a consent the customer owns
   and has approved: verify the run's attestation against the bundle's nonce, as
   Airlock's own verifier does (`airlock verify-evidence`, with the node images and trust
   roots Airlock publishes); then sign a binding (section 6) naming the bundle's
   `device_key_jkt`, the consent and the bundle's `run_id`, valid at most 5 minutes, with
   a P-256 key whose public JWK goes in the agent's manifest as `selfUseBindingKey`.
   Airlock's stand-in is `POST /sandbox/bindings` with
   `{ consentId, evidence: { bundle, attestation } }` → `{ binding }`, living 4 minutes.
2. **Serve the bound device.** Accept the consent fetch and the FI request and fetch,
   in the ReBIT shapes, from a caller that presents the binding and a DPoP proof by the
   key it names, instead of an FIU entity token. Sign responses as today
   (`x-jws-signature`); the enclave checks them against the manifest's `consentSigner`.

Airlock's stand-in, and the mock it tests against, use the headers
`Authorization: Binding <jws>` and `DPoP: <proof>` on every call. The consent artefact
is signed by Saafe as for any consent.

## 5. Airlock's side, as built

| Capability | Status |
|---|---|
| The reply key in the bundle | Built. Start run takes `replyKey`; the bundle carries it as `reply_key` |
| The attested key as ReBIT KeyMaterial | Built. `fi_dh_key` with `fi_key_nonce` and `fi_key_expiry`, attested in the bundle |
| AA credentials in the run | None are held. The enclave fetches under the one-access binding, which only its device key can use |
| The self-use consent check | Built. Signed by `consentSigner`, purpose 102, DataLife at most 7 days, valid now, the consent the binding names. The data-consumer field is not checked: what it holds for self-use is open |
| Raw evidence | Built. `GET /v1/runs/<id>/evidence` |
| The approved list | Built. `GET /.well-known/airlock-approved.json`, signed by the key-list signer |
| The access record | Partly. The chain has every step, including `binding.verified` with the consent id; the reply note does not yet carry the consent id or the binding digest |

Still to come from Airlock:

- The Android verifier (section 3.4).
- Promotion refusing a self-use version without `selfUseBindingKey` and `consentSigner`.
  Today such a version is promoted and every run refuses at start.
- **PII stripping.** Sahamati's position (2026-12-15): PII is stripped in the AA's response,
  and Airlock's PII stripper is implemented. This guide has not verified either. How the
  AA's response is stripped, and by whom, is not specified here and has to be agreed with
  Saafe's AA team, because it must fit ReBIT's rule that the AA does not read the
  financial information. Before relying on the Airlock stripper, rerun the cases the
  laptop pass of 2026-12-09 failed: a holder's name outside a ReBIT `Profile/Holders`
  (a `holder` field, another document format), a name inside a UPI narration, and an email
  address. In that pass PAN, mobile, account number, IFSC and UPI id were masked and
  those three were not.
- The approved list is signed on every request, with no stored copy as the key list has.

## 6. Wire formats

**Session bundle** (the evidence is taken over its RFC 8785 form). Airlock's fixture is
`contract/fixtures/exchange/bundle-self-use.json`; reproduce its nonce byte for byte.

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

Nonce in the evidence: `hex(SHA-256(JCS(bundle)))`, lowercase. Reject a bundle that has
some but not all of the four self-use fields.

**Binding** (Airlock stand-in): compact JWS, header `{ "alg": "ES256", "typ": "airlock-binding+jwt" }`,
signed by Saafe's binding key (`selfUseBindingKey` in the manifest):

```json
{ "cnf": { "jkt": "<device_key_jkt>" }, "consent_id": "<consent id>", "run_id": "<run_id>", "iat": 1765260000, "exp": 1765260300 }
```

`exp` at most 300 seconds after `iat`. The enclave refuses with `binding_malformed`,
`binding_signature`, `binding_run`, `binding_key`, `binding_expired` or
`binding_consent`.

**DPoP proof** (RFC 9449), on every call the enclave makes to the AA: ES256 by the device
key, header `typ: dpop+jwt` with the public `jwk`, claims `htm`, `htu`, `iat`, `jti`.
No `ath` yet.

**Approved list**: `GET /.well-known/airlock-approved.json` → `{ "jws": "<compact JWS>" }`,
header `{ "alg": "ES256", "kid", "typ": "airlock-approved+jwt" }`, verified under the
deployment's key-list root. Payload:

```json
{
  "schema": "airlock.approved.v1",
  "issued_at": "<RFC 3339>",
  "pairs": [ { "node_image": "<GCE image name>", "uki_digest": "<digest>", "agent_manifest_digest": "sha256:<64 hex>" } ]
}
```

Match the measured UKI digest and agent digest; `node_image` is for display.

**Reply**: Airlock's envelope `{ "suite": "HPKE-base/X25519-HKDF-SHA256/HKDF-SHA256/ChaCha20Poly1305", "enc": "<base64url>", "ct": "<base64url>" }`,
HPKE base mode, no AAD, info `airlock.reply.v1|<run_id>|<manifest_digest>`. HPKE's
input is `enc` followed by `ct`. `airlock open` opens it with the same key and info.

**Answer**, the agent's JSON. The PFM Categorisation Agent v3 returns:

```json
{
  "transactions": [ { "date": "YYYY-MM-DD", "amount": -1234.5, "narration": "…", "category": "FOOD" } ],
  "summary": { "total_income": 0, "total_spend": 0, "net_cashflow": 0, "top_categories": [ { "category": "FOOD", "amount": 0 } ] }
}
```

Categories: INCOME, RENT, EMI_LOAN, FOOD, UTILITY, TRANSFER_INTERNAL, SHOPPING, HEALTH,
TRAVEL, ENTERTAINMENT, FEES_CHARGES, OTHER. Identifiers in narrations arrive masked
(`X` per character): PAN, mobile, account number, IFSC and UPI id were masked in the
2026-12-09 pass. Names and email addresses are covered by the stripping described in
section 5, which is not yet verified, so until it is, treat narrations as personal data.
The reference renders this shape; anything else is shown raw.

**Access record**: `{ runId, at, ukiDigest, agentManifestDigest, consentId, receipts: [ { type, at } ] }`,
built by the backend from the chain; `consentId` from `binding.verified`. The receipts
of a self-use run include: `enclave.attested` (`run.mode` = `self_use`),
`request.verified`, `binding.verified`, `consent.fetched`, `consent.verified`,
`fi.requested`, `fi.received`, `consent.applied`, the input scans, `input.decrypted`,
`workload.started`, the output scans, `output.released` (`destination` = `device`),
`data.deleted`.

**Stored on the device**: the envelope, the verification record, the consent id, the
fetch time and the access record. Deleted 7 days after the fetch.

## 7. The Kotlin port

What to port, by reference file (all under `reference-client/`).

| Reference | Port | Library |
|---|---|---|
| `src/selfuse/bundle.ts` | Bundle types, JCS nonce | An RFC 8785 canonicaliser (for example `java-json-canonicalization`); SHA-256 from the JDK |
| `src/selfuse/evidence.ts` | Policy, the nine checks, the approved-list JWS | Nimbus JOSE+JWT for ES256 JWS; the hardware verifier is section 3.4 |
| `src/selfuse/hpke.ts` | Envelope seal and open, X25519 keys | Tink HPKE: DHKEM X25519-HKDF-SHA256, HKDF-SHA256, ChaCha20-Poly1305 |
| `src/selfuse/attested.ts` | The flow and its interfaces (`SelfUseAa`, `EnclaveClient`) | Coroutines |
| `src/selfuse/answer.ts` | Answer normalisation | kotlinx.serialization |
| `src/selfuse/http.ts` | The session API client | OkHttp or Ktor |

Then the acceptance tests in `tests/attested.test.ts` translated one to one, driven by
conformance vectors (the kit's `reference-client/vectors/`; section 9): Airlock's `bundle-self-use.json` (canonical form and nonce; in the
reference as `reference-client/tests/fixtures/bundle-self-use.json`, with the test that reproduces it), an
evidence sample and the roots it verifies under, an approved list and its signer, a
binding and the key that signed it, a session reply key pair (synthetic), and an
envelope sealed to it for a known run id and manifest digest. Byte-for-byte agreement on
the nonce and a successful open of the envelope are what make the port trustworthy.

Steps:

1. Port the protocol files and run the vectors.
2. Implement `SelfUseAa` over Saafe's self-use consent code and the new binding call.
3. Implement `confirm` with Saafe's UI. Show every field of the verified summary.
4. Carry the trust material in configuration: the key-list root, the hardware roots the
   verifier needs; fetch the approved list per session. Keep the production debug rule.
5. Keep the session key on the device; "forget this device" replaces it and deletes
   everything sealed to it.
6. Build the backend's session API over the Airlock routes in section 4.1.
7. Build the AA's binding and customer-side API (section 4.2), or agree a format with
   Octic first so Airlock can drop its stand-in.
8. Run end to end in the sandbox, on the organisation's sandbox VM, with a sandbox
   consent and synthetic data.

## 8. Not verified, and open

| Item | Status |
|---|---|
| Saafe's binding: format, signing key, customer approval step, lifetime, how Saafe verifies the evidence before binding | Airlock's stand-in in sections 4.2 and 6 until Saafe specifies its own |
| PII stripping: in the AA's response, and by Airlock's stripper (holders' names outside a ReBIT Profile, names in narrations, email addresses) | Stated as in place by Sahamati on 2026-12-15; not verified here. The AA-response mechanism is unspecified (section 5). Recheck the 2026-12-09 cases |
| Saafe's customer-side API and how a bound device proves possession | Stand-in: ReBIT shapes, `Authorization: Binding`, DPoP |
| The KeyMaterial curve the AA and FIPs accept | Airlock sends `X25519` (PEM SPKI) and refuses `Curve25519`. The AA and FIPs must accept it before a real fetch |
| What the consent artefact's data consumer holds for self-use | To settle with the AA; Airlock does not check it yet |
| A device-side TDX/vTPM verifier | Not in the PoC: bypassed for sandbox bundles (section 3.4). A later build adds it: Octic's Go verifier via gomobile, or Saafe's port (package D) |
| Whether Android Keystore can hold an X25519 agreement key | Not verified |
| Whether a result on the device inherits the 7-day data life of the raw data | Not stated in CT019; the reference deletes it after 7 days |
| Who operates the enclave's organisation | Open. In this design the enclave is a device of Saafe's AA client; CC035 and RBI para 14(6) and 14(8) bear on whether Saafe, Octic or a third party runs it |
| Regulatory status of the whole flow | Not permitted under ReBIT §5.3 today; proposal pending |

Synthetic data only, in every environment, until the regulatory position changes.
The reference app refuses records not marked synthetic.

## 9. Completing the integration: work packages

The kit gives Saafe the guide, a runnable reference, a session API spec
(`spec/session-api.openapi.yaml`), a Kotlin skeleton (`kotlin/SelfUse.kt`) and conformance
vectors (`reference-client/vectors/`). Four work packages finish it. Each lists what it
needs from others and how to know it is done.

**A. The app (Saafe mobile).** Needs: nothing outside Saafe to start.
1. Port the protocol files (section 7) into the skeleton and make `kotlin/SelfUse.kt` build.
2. Pass the vectors. For the PoC: `01` nonce, `05` binding, `06` reply envelope and `07` the
   PoC bypass. For the later build with the verifier: also `02` verified session, `03` seven
   refusals by name and `04` approved list. The hardware step in `02` and `03` is the mock's
   JWS; a real verifier replaces only that step (package D).
3. Implement `SelfUseAa` on Saafe's self-use consent code (purpose 102, DataLife at most 7 days).
4. Build the confirmation screen with every field of the verified summary (section 3.2).
5. Store the sealed result, the verification record, the consent id and the access record; delete them 7 days after the fetch.
Done when: vectors `01`, `05`, `06` and `07` pass in the app's test suite (all seven once package D lands), and the reference's
`tests/attested.test.ts` cases each have a Kotlin equivalent that passes.

**B. The backend (Saafe).** Needs from Octic: the Airlock client credential and the organisation's `self_use` run mode (guide 4.1); the workload id and agent version for the PFM agent.
1. Implement the four routes in `spec/session-api.openapi.yaml` over the Airlock calls in section 4.1.
2. Relay `bundle` and `attestation` unchanged; return the sealed output unopened; pass Airlock refusals on by name.
3. Never treat Airlock's `verdict` as the device's verification.
Done when, against the sandbox: `POST /sessions` returns the `bundle` and `attestation` byte for byte as Airlock's `GET /v1/runs/<id>/evidence` gave them; hand-in is accepted and `/output` returns the sealed envelope unchanged; each refusal in section 4.1 surfaces by name. The reference client pointed at your backend ("AA backend session API URL") reaches the confirmation step only once a device verifier exists (package D); before that it stops at `evidence`, which is correct.

**C. The AA server (Saafe).** Needs from Octic: the agent manifest fields `selfUseBindingKey` and `consentSigner` set to Saafe's public keys; Airlock's stand-in (`POST /sandbox/bindings`) as the behavioural reference.
1. Issue the binding (section 4.2 and 6): verify the attestation against the bundle's nonce, take the device key and run from the bundle, sign ES256 with typ `airlock-binding+jwt`, at most 300 seconds.
2. Serve the bound device: consent and FI requests carrying `Authorization: Binding` and a DPoP proof; sign responses as today.
3. Accept the enclave's `X25519` KeyMaterial curve (section 8).
Done when: `reference-client/vectors/05-binding.json` accepts what your AA issues (check the claims and header against it), and an enclave run in the sandbox reaches `fi.received`.

**D. The device evidence verifier (later build; the PoC bypasses it).** Needs from Octic: its Go verifier (`attest/confidentialvm_verify.go`) built for Android with gomobile, or the specification to port; the trust roots and node images Airlock publishes.
1. Implement `EvidenceVerifier` (section 3.4): vTPM quote to the cloud root, TDX quote to Intel's root, event log replayed to the measurements, nonce from the quote.
2. Fetch the approved list per session and keep the production debug rule.
Done when: a real sandbox attestation verifies on a device and yields the measurements the approved list names, and a tampered one is refused as `evidence` or `nonce-mismatch`. Until then the PoC runs with the bypass:
- sandbox bundles only (the app refuses a `production` bundle);
- the confirmation screen and the stored record say the hardware evidence was not verified;
- the bypass is a build-time flag, with no setting in the running app; a production build
  must not set it, so Saafe builds release variants without it (in Kotlin, a `BuildConfig`
  field that is `false` in release and checked where the policy is made);
- when the verifier ships, remove the switch and pass vectors `02` to `04`.

**E. End to end, sandbox.** Needs A to C (D in the later build), the organisation's sandbox VM, a sandbox consent and synthetic data.
Run the 14 steps once with the app on a device or emulator; keep the chain export (`GET /v1/runs/<id>/chain`) and check the receipts against section 6 (`enclave.attested` to `data.deleted`, `output.released` with `destination` = `device`).
Done when: the app shows the insights, the access record lists the receipts, and the chain verifies with `airlock verify-note`.

**Send to Sahamati when A passes:** the vector results; and from E the chain export, so the receipts and the nonce can be compared.

## References

- Briefing, *PFM self-use with attested processing*, draft 2026-12-07, prepared for Saafe.
- Octic, *Getting started as an FIU* (Airlock): sections 1 (run modes), 3 (reply key), 6
  (your system calls Airlock), 7 (receipts), 10 (verifying a run yourself).
- Octic Airlock ADR 0041, *Self-use runs*, and plan 066.
- Sahamati, draft proposal on attested processing for self-use, draft of 2026-11-27.
- Sahamati fair-use template CT019 (purpose 102).
- `reference-client/` in this kit: `src/selfuse/`, `src/mock/attestedEnclave.ts`, `tests/attested.test.ts`.
