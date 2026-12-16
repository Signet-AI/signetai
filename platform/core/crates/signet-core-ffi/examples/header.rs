fn main() {
    let crate_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let config = cbindgen::Config {
        language: cbindgen::Language::C,
        pragma_once: true,
        documentation: false,
        autogen_warning: None,
        trailer: Some(r#"
#define SIGNET_CORE_BUFFER_OWNERSHIP "Every returned buffer, including errors, is owned by the caller and must be freed exactly once with signet_core_buffer_free."
#define SIGNET_CORE_HANDLE_OWNERSHIP "Handles are opaque registry tokens. Close is idempotent. Calls on a closed token fail. Never dereference a handle."
#define SIGNET_CORE_THREADING "Calls and close may race; each handle serializes execution. Close waits for an active call."
#define SIGNET_CORE_CALL_STATUS "Call returns 0 for a decoded application response (including errors), -1 for transport failure. Open returns NULL on failure and still returns an owned error buffer."
"#.to_owned()),
        ..Default::default()
    };
    let bindings = cbindgen::Builder::new()
        .with_crate(crate_dir)
        .with_config(config)
        .generate()
        .expect("generate C ABI header");
    bindings.write_to_file(std::env::args_os().nth(1).expect("output header path"));
}
