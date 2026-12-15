/**
 * Build-time PoC switch. Off unless the app is BUILT with VITE_POC_SKIP_HARDWARE_CHECK=true, so there is
 * no setting, checkbox or stored config that can turn it on in a running app.
 *
 *   VITE_POC_SKIP_HARDWARE_CHECK=true bunx tauri android build --apk ...
 *
 * When on, the https attested path skips the device-side hardware evidence check (sandbox bundles only,
 * labelled NOT VERIFIED on screen; integration guide, section 3.4). A later build adds the verifier and
 * removes this switch. A production build must not set it.
 */
type Env = { env?: Record<string, string | undefined> };
export const POC_SKIP_HARDWARE_CHECK: boolean = (import.meta as unknown as Env).env?.["VITE_POC_SKIP_HARDWARE_CHECK"] === "true";
