# Attested self-use PFM: integration kit for Saafe

For Saafe engineering. **Design only, not permitted today. Synthetic data only.**

This kit has what Saafe's mobile, backend and AA teams need to add attested self-use PFM
to the Saafe app: the integration guide and a working reference client.

| Path | What it is |
|---|---|
| `docs/saafe-pfm-app-integration.md` | The integration guide. Start here: the 14-step flow, what Saafe's app, backend and AA server supply, the Airlock calls behind the session API, wire formats, the Kotlin port, and what is not verified. |
| `reference-client/` | The reference client (TypeScript, Tauri 2 Android shell). The attested self-use flow is in `src/selfuse/`; its in-process mock enclave and AA are in `src/mock/attestedEnclave.ts`; its acceptance tests are `tests/attested.test.ts`; Airlock's bundle fixture is `tests/fixtures/bundle-self-use.json`. The TypeScript is the executable specification; Saafe builds in Kotlin. |

## Run the reference

```sh
cd reference-client
bun install
bun test          # in-process, no network
bun run dev       # browser tab; opens in "Attested enclave (self-use, Airlock confidential VM)"
```

The app opens on the in-app mock enclave and AA, so a full 14-step run works with no
network: verify the evidence, confirm, bind, open the sealed result.

## What Saafe supplies

Three things, in the guide's sections 3 and 4:

1. **`SelfUseAa`** in the app: `createConsent` (your existing self-use consent flow, purpose 102) and `bind`.
2. **The session API** on Saafe's backend, over Airlock's run routes (guide section 4.1).
3. **The binding and the customer-side API** on Saafe's AA server (guide section 4.2).

The device-side TDX and vTPM evidence verifier does not exist yet; the reference ships a
mock one and refuses real evidence by name (guide section 3.4).

## Status

- The ReBIT customer-protection standard (§5.3) requires self-use keys on the device and
  decryption on the device only. This design departs from both and follows Sahamati's draft
  proposal for a new sub-point under §5.3. It is a design to review and test with synthetic
  data, not a feature to ship.
- No device, AA server or FIP has taken part in a self-use access. The reference has run
  only against its in-process mock; Airlock's self-use run only against its own mock AA.
- The reference app refuses records that are not marked synthetic.

Nothing here states a commitment by any organisation.
