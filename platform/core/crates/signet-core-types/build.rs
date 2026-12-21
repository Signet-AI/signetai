#![forbid(unsafe_code)]

use std::{env, fs, path::Path};
use syn::{Item, Meta, Token, Visibility, punctuated::Punctuated};

fn visit(directory: &Path, root: &str, modules: &[String], declarations: &mut Vec<String>) {
    let mut paths: Vec<_> = fs::read_dir(directory)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    paths.sort();
    for path in paths {
        if path.is_dir() {
            let mut next = modules.to_vec();
            next.push(path.file_name().unwrap().to_str().unwrap().to_owned());
            visit(&path, root, &next, declarations);
            continue;
        }
        if path.extension().is_none_or(|extension| extension != "rs") {
            continue;
        }
        println!("cargo:rerun-if-changed={}", path.display());
        let source = fs::read_to_string(&path).unwrap();
        let parsed = syn::parse_file(&source).unwrap();
        let stem = path.file_stem().unwrap().to_str().unwrap();
        let mut module = modules.to_vec();
        if stem != "mod" && stem != "lib" {
            module.push(stem.to_owned());
        }
        for item in parsed.items {
            let (name, attrs, visibility) = match item {
                Item::Struct(item) => (item.ident, item.attrs, item.vis),
                Item::Enum(item) => (item.ident, item.attrs, item.vis),
                _ => continue,
            };
            if !matches!(visibility, Visibility::Public(_)) {
                continue;
            }
            let serializable = attrs
                .iter()
                .filter(|attr| attr.path().is_ident("derive"))
                .any(|attr| {
                    attr.parse_args_with(Punctuated::<Meta, Token![,]>::parse_terminated)
                        .unwrap()
                        .iter()
                        .any(|meta| {
                            meta.path().segments.last().is_some_and(|segment| {
                                segment.ident == "Serialize" || segment.ident == "Deserialize"
                            })
                        })
                });
            if serializable {
                declarations.push(format!(
                    "register::<{}::{}::{}>(&mut output);",
                    root,
                    module.join("::"),
                    name
                ));
            }
        }
    }
}

fn main() {
    let mut declarations = Vec::new();
    visit(
        Path::new("../signet-core/src"),
        "signet_core",
        &[],
        &mut declarations,
    );
    visit(
        Path::new("src/contracts"),
        "crate::contracts",
        &[],
        &mut declarations,
    );
    let output = format!(
        "fn generated() -> Output {{ let mut output = Output::default(); {} output }}",
        declarations.join("\n")
    );
    fs::write(
        Path::new(&env::var("OUT_DIR").unwrap()).join("registrations.rs"),
        output,
    )
    .unwrap();
}
