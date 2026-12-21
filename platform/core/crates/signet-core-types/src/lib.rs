#![forbid(unsafe_code)]

pub mod contracts;

use schemars::JsonSchema;
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, path::Path};
use ts_rs::{Config, TS};

#[derive(Default)]
struct Output {
    declarations: BTreeMap<String, String>,
    schemas: BTreeMap<String, Value>,
}

fn register<T: TS + JsonSchema>(output: &mut Output) {
    let config = Config::default().with_large_int("number");
    let original = T::ident(&config);
    let name = if std::any::type_name::<T>() == "signet_core::migrations::runner::Outcome" {
        "MigrateResult".to_owned()
    } else {
        original.clone()
    };
    let declaration =
        T::decl(&config).replacen(&format!("type {original}"), &format!("type {name}"), 1);
    assert!(
        output
            .declarations
            .insert(name.clone(), format!("export {declaration}"))
            .is_none(),
        "Duplicate wire type {name}"
    );
    let schema = schemars::schema_for!(T);
    let mut schema = serde_json::to_value(schema).unwrap();
    if let Some(object) = schema.as_object_mut() {
        object.remove("$schema");
        if let Some(Value::Object(definitions)) = object.remove("$defs") {
            for (name, definition) in definitions {
                output.schemas.entry(name).or_insert(definition);
            }
        }
    }
    output.schemas.insert(name, schema);
}

include!(concat!(env!("OUT_DIR"), "/registrations.rs"));

pub fn write(directory: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let output = generated();
    fs::create_dir_all(directory)?;
    fs::write(
        directory.join("index.ts"),
        output
            .declarations
            .values()
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
            + "\n",
    )?;
    let components = json!({ "schemas": output.schemas });
    let encoded =
        serde_json::to_string_pretty(&components)?.replace("#/$defs/", "#/components/schemas/");
    fs::write(directory.join("openapi-components.json"), encoded + "\n")?;
    Ok(())
}
