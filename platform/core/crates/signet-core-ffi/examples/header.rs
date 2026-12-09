fn main() {
    let crate_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let config = cbindgen::Config {
        language: cbindgen::Language::C,
        include_guard: Some("SIGNET_CORE_H".into()),
        documentation: false,
        autogen_warning: None,
        ..Default::default()
    };
    let bindings = cbindgen::Builder::new()
        .with_crate(crate_dir)
        .with_config(config)
        .generate()
        .expect("generate C ABI header");
    bindings.write_to_file(std::env::args_os().nth(1).expect("output header path"));
}
