use std::collections::BTreeMap;
use std::sync::OnceLock;

use super::{Artifacts, Context};
use crate::{Connection, Params, Result, Rows};

pub(crate) const TRIGGERS_SQL: &str =
    "SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND name GLOB 'authority_version_*'";

pub(super) const ARTIFACTS: Artifacts = Artifacts {
    tables: &["authority_version"],
    indexes: &[],
    verify: Some(verify),
    columns: &[],
};

const BUMP: &str = "BEGIN UPDATE authority_version SET version = random() WHERE id = 1; END";

const AUTHORITY_COLUMNS: &[(&str, &[&str])] = &[
    (
        "agents",
        &["archived_at", "id", "policy_group", "read_policy"],
    ),
    (
        "api_keys",
        &[
            "agent_id",
            "allowed_projects_json",
            "device_id",
            "expires_at",
            "id",
            "kind",
            "legacy",
            "parent_key_id",
            "permissions_json",
            "revoked_at",
            "role",
            "scope_json",
            "session_id",
            "user_id",
        ],
    ),
    (
        "auth_sessions",
        &[
            "access_expires_at",
            "id",
            "permission_ceiling_json",
            "revoked_at",
            "source_key_ceiling_json",
            "source_key_id",
            "user_id",
        ],
    ),
    (
        "classification_assignments",
        &["agent_id", "classification_id", "target_id", "target_kind"],
    ),
    (
        "classification_audience",
        &["classification_id", "principal_id", "principal_kind"],
    ),
    (
        "compartment_members",
        &["classification_id", "compartment_id"],
    ),
    ("compartments", &["id"]),
    ("devices", &["id", "revoked_at", "user_id"]),
    ("group_members", &["group_id", "user_id"]),
    ("org_jobs", &["id", "kind", "params_json", "status"]),
    (
        "organization",
        &[
            "claimed_at",
            "id",
            "legacy_key_deadline",
            "organization_agent_id",
        ],
    ),
    ("users", &["compliance", "id", "role", "status"]),
];

fn definitions() -> &'static [(String, String)] {
    static DEFINITIONS: OnceLock<Vec<(String, String)>> = OnceLock::new();
    DEFINITIONS.get_or_init(|| {
        AUTHORITY_COLUMNS
            .iter()
            .flat_map(|(table, columns)| {
                let changed = columns
                    .iter()
                    .map(|column| format!("OLD.{column} IS NOT NEW.{column}"))
                    .collect::<Vec<_>>()
                    .join(" OR ");
                [
                    ("insert", format!("AFTER INSERT ON {table} {BUMP}")),
                    ("delete", format!("AFTER DELETE ON {table} {BUMP}")),
                    (
                        "update",
                        format!(
                            "AFTER UPDATE OF {} ON {table} WHEN {changed} {BUMP}",
                            columns.join(", ")
                        ),
                    ),
                ]
                .map(|(event, body)| {
                    let name = format!("authority_version_{table}_{event}");
                    let sql = format!("CREATE TRIGGER {name} {body}");
                    (name, sql)
                })
            })
            .collect()
    })
}

fn normalized(sql: &str) -> String {
    sql.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

pub(crate) fn missing_trigger(rows: &Rows) -> Option<String> {
    let held = (0..rows.len())
        .filter_map(|index| {
            Some((
                rows.value(index, "name")?.as_str()?,
                normalized(rows.value(index, "sql")?.as_str()?),
            ))
        })
        .collect::<BTreeMap<_, _>>();
    definitions()
        .iter()
        .find_map(|(name, sql)| match held.get(name.as_str()) {
            None => Some(format!("trigger \"{name}\"")),
            Some(found) if *found != normalized(sql) => Some(format!("trigger \"{name}\" body")),
            Some(_) => None,
        })
}

fn verify(db: &mut dyn Connection) -> Result<Option<String>> {
    if let Some(missing) = missing_trigger(&db.query(TRIGGERS_SQL, Params::None)?) {
        return Ok(Some(missing));
    }
    Ok(db
        .query("SELECT 1 FROM authority_version WHERE id = 1", Params::None)?
        .is_empty()
        .then(|| "row \"authority_version\" 1".to_owned()))
}

pub(super) fn up(conn: &mut dyn Connection, _ctx: &Context) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS authority_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);
         INSERT OR IGNORE INTO authority_version (id, version) VALUES (1, random());",
    )?;
    for (name, sql) in definitions() {
        conn.execute_batch(&format!("DROP TRIGGER IF EXISTS {name}; {sql};"))?;
    }
    Ok(())
}
