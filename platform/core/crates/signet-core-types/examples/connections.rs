#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use syn::{Field, ItemType, Signature, UseRename, visit::Visit};

#[derive(Deserialize)]
struct Source {
    path: String,
    content: String,
}

#[derive(Default, Serialize)]
struct Inspection {
    path: String,
    signatures: Vec<String>,
    escapes: Vec<String>,
}

#[derive(Default)]
struct ConnectionPath(bool);

impl<'a> Visit<'a> for ConnectionPath {
    fn visit_path(&mut self, path: &'a syn::Path) {
        if path
            .segments
            .iter()
            .any(|segment| segment.ident == "Connection")
        {
            self.0 = true;
        }
        syn::visit::visit_path(self, path);
    }
}

impl<'a> Visit<'a> for Inspection {
    fn visit_signature(&mut self, signature: &'a Signature) {
        let mut connection = ConnectionPath::default();
        connection.visit_signature(signature);
        if connection.0 {
            self.signatures.push(signature.ident.to_string());
        }
        syn::visit::visit_signature(self, signature);
    }

    fn visit_item_type(&mut self, item: &'a ItemType) {
        let mut connection = ConnectionPath::default();
        connection.visit_type(&item.ty);
        if connection.0 {
            self.escapes.push(format!("type {}", item.ident));
        }
        syn::visit::visit_item_type(self, item);
    }

    fn visit_field(&mut self, field: &'a Field) {
        let mut connection = ConnectionPath::default();
        connection.visit_type(&field.ty);
        if connection.0 {
            self.escapes
                .push(if matches!(field.vis, syn::Visibility::Inherited) {
                    "connection field".to_owned()
                } else {
                    "visible connection field".to_owned()
                });
        }
        syn::visit::visit_field(self, field);
    }

    fn visit_use_rename(&mut self, item: &'a UseRename) {
        if item.ident == "Connection" {
            self.escapes.push(format!("alias {}", item.rename));
        }
        syn::visit::visit_use_rename(self, item);
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let input = std::io::read_to_string(std::io::stdin())?;
    let sources: Vec<Source> = serde_json::from_str(&input)?;
    let mut inspections = Vec::new();
    for source in sources {
        let mut inspection = Inspection {
            path: source.path,
            ..Inspection::default()
        };
        inspection.visit_file(&syn::parse_file(&source.content)?);
        inspections.push(inspection);
    }
    println!("{}", serde_json::to_string(&inspections)?);
    Ok(())
}
