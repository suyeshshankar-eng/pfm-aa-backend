// The app logic (device keys, verifiable presentation, queue transport, unsealing)
// lives in the TypeScript layer on WebCrypto. Rust only hosts the webview and the
// app-private store; a Keystore/StrongBox-backed signer would be added here as a
// Tauri plugin (see README → Hardening).
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::new().build())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
