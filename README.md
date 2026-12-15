# Attested self-use PFM: integration kit for Saafe

For Saafe engineering. **Design only, not permitted today. Synthetic data only.**

This kit has what Saafe's mobile, backend and AA teams need to add attested self-use PFM
to the Saafe app: the integration guide and a working reference client.

| Path | What it is |
|---|---|
| `docs/saafe-pfm-app-integration.md` | The integration guide (the same text is in a Google Doc: https://docs.google.com/document/d/1hE7Ud0U5EgTN5ekL2vANnIZ98iimwQmP_79d-uZLQ4Q/edit, access set by its owner).  Start here: the 14-step flow, what Saafe's app, backend and AA server supply, the Airlock calls behind the session API, wire formats, the Kotlin port, and section 9, the work packages that finish the integration. |
| `spec/session-api.openapi.yaml` | The API Saafe's backend exposes to the app (four routes), with the Airlock calls behind each in the guide. |
| `kotlin/SelfUse.kt` | A Kotlin skeleton of the app side: models, the three interfaces, the flow, and the order of checks. Not compiled by Sahamati. |
| `reference-client/vectors/` | Conformance vectors: bundle nonce, a verified session, seven refusals by name, the approved list, the binding, the reply envelope, and the PoC hardware bypass. A port is conformant when it reaches each `expect` from its `input`. All keys are throwaway and all values synthetic. |
| `reference-client/` | The reference client (TypeScript, Tauri 2 Android shell): the attested self-use flow in `src/selfuse/`, its in-process mock enclave and AA in `src/mock/attestedEnclave.ts`, acceptance tests in `tests/`. The TypeScript is the executable specification; Saafe builds in Kotlin. |

## Run the reference

```sh
cd reference-client
bun install
bun test          # 119 tests, in-process, no network (includes replaying vectors/)
bun scripts/make-vectors.ts   # regenerates vectors/ if you change the reference
bun run dev       # browser tab; opens in "Attested enclave (self-use, Airlock confidential VM)"
```

The app opens on the in-app mock enclave and AA, so a full 14-step run works with no
network: verify the evidence, confirm, bind, open the sealed result.

## How to finish the integration

Work through section 9 of the guide: A the app, B the backend, C the AA server, D the device
evidence verifier, E an end-to-end sandbox run. Each package says what it needs and when it is done.
Start with A: port `kotlin/SelfUse.kt` and pass the vectors.

## What Saafe supplies

Three things, in the guide's sections 3 and 4:

1. **`SelfUseAa`** in the app: `createConsent` (your existing self-use consent flow, purpose 102) and `bind`.
2. **The session API** on Saafe's backend, over Airlock's run routes (guide section 4.1).
3. **The binding and the customer-side API** on Saafe's AA server (guide section 4.2).

The device-side TDX and vTPM evidence verifier is a later build. The PoC bypasses the hardware
check for sandbox bundles, labelled NOT VERIFIED on screen (guide sections 3.4 and 9, vector 07).

## Status

- The ReBIT customer-protection standard (§5.3) requires self-use keys on the device and
  decryption on the device only. This design departs from both and follows Sahamati's draft
  proposal for a new sub-point under §5.3. It is a design to review and test with synthetic
  data, not a feature to ship.
- No device, AA server or FIP has taken part in a self-use access. The reference has run
  only against its in-process mock; Airlock's self-use run only against its own mock AA.
- The reference app refuses records that are not marked synthetic.

Nothing here states a commitment by any organisation.
