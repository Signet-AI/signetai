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
    let mut output = generated();
    let types = Config::default().with_large_int("number");
    use signet_core::domain_contract::{DomainOperation, registrations};
    let mut records = BTreeMap::new();
    for entry in registrations() {
        let name = entry.operation.name();
        assert!(
            records.insert(name, entry).is_none(),
            "Duplicate registration for {name}"
        );
    }
    assert_eq!(
        records.len(),
        DomainOperation::ALL.len(),
        "Missing domain registration"
    );
    let record_type =
        |name: &str,
         field: fn(&signet_core::domain_contract::DomainRegistration, &Config) -> String| {
            let fields = records
                .iter()
                .map(|(op, entry)| format!("readonly {op:?}: {};", field(entry, &types)))
                .collect::<Vec<_>>()
                .join(" ");
            format!("export type {name} = {{ {fields} }};")
        };
    output.declarations.insert(
        "DomainOpOwnerKinds".into(),
        record_type("DomainOpOwnerKinds", |entry, _| {
            format!("{:?}", entry.owner_kind)
        }),
    );
    output.declarations.insert(
        "DomainResponses".into(),
        record_type("DomainResponses", |entry, cfg| (entry.response_type)(cfg)),
    );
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
    let vocabulary = [
        ("ENTITY_TYPES", "EntityType"),
        ("ATTRIBUTE_KINDS", "AttributeKind"),
        ("ATTRIBUTE_STATUSES", "AttributeStatus"),
        ("CLAIM_TIME_PRECISIONS", "ClaimTimePrecision"),
        ("ONTOLOGY_ROW_STATUSES", "OntologyRowStatus"),
        ("DEPENDENCY_TYPES", "DependencyType"),
        (
            "EPISTEMIC_ASSERTION_PREDICATES",
            "EpistemicAssertionPredicate",
        ),
        ("EPISTEMIC_ASSERTION_STATUSES", "EpistemicAssertionStatus"),
        (
            "ONTOLOGY_CONTRADICTION_STATUSES",
            "OntologyContradictionStatus",
        ),
    ]
    .map(|(name, kind)| {
        format!(
            "export const {name} = {} as const;\n",
            output.schemas[kind]["enum"]
        )
    });
    fs::write(directory.join("vocabulary.ts"), vocabulary.concat())?;
    let components = json!({ "schemas": output.schemas });
    let encoded =
        serde_json::to_string_pretty(&components)?.replace("#/$defs/", "#/components/schemas/");
    fs::write(directory.join("openapi-components.json"), encoded + "\n")?;
    Ok(())
}
