use super::{Artifacts, Context};
use crate::{Connection, Result};

pub(crate) const TRIGGERS: &[&str] = &[
    "authority_version_agents_insert",
    "authority_version_agents_delete",
    "authority_version_agents_update",
    "authority_version_api_keys_insert",
    "authority_version_api_keys_delete",
    "authority_version_api_keys_update",
    "authority_version_auth_sessions_insert",
    "authority_version_auth_sessions_delete",
    "authority_version_auth_sessions_update",
    "authority_version_classification_assignments_insert",
    "authority_version_classification_assignments_delete",
    "authority_version_classification_assignments_update",
    "authority_version_classification_audience_insert",
    "authority_version_classification_audience_delete",
    "authority_version_classification_audience_update",
    "authority_version_compartment_members_insert",
    "authority_version_compartment_members_delete",
    "authority_version_compartment_members_update",
    "authority_version_compartments_insert",
    "authority_version_compartments_delete",
    "authority_version_compartments_update",
    "authority_version_devices_insert",
    "authority_version_devices_delete",
    "authority_version_devices_update",
    "authority_version_group_members_insert",
    "authority_version_group_members_delete",
    "authority_version_group_members_update",
    "authority_version_org_jobs_insert",
    "authority_version_org_jobs_delete",
    "authority_version_org_jobs_update",
    "authority_version_organization_insert",
    "authority_version_organization_delete",
    "authority_version_organization_update",
    "authority_version_users_insert",
    "authority_version_users_delete",
    "authority_version_users_update",
];

pub(super) const ARTIFACTS: Artifacts = Artifacts {
    tables: &["authority_version"],
    indexes: &[],
    triggers: TRIGGERS,
    columns: &[],
};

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

pub(super) fn up(conn: &mut dyn Connection, _ctx: &Context) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS authority_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);
         INSERT OR IGNORE INTO authority_version (id, version) VALUES (1, random());",
    )?;
    let bump = "BEGIN UPDATE authority_version SET version = random() WHERE id = 1; END";
    for (table, columns) in AUTHORITY_COLUMNS {
        let changed = columns
            .iter()
            .map(|column| format!("OLD.{column} IS NOT NEW.{column}"))
            .collect::<Vec<_>>()
            .join(" OR ");
        conn.execute_batch(&format!(
            "CREATE TRIGGER IF NOT EXISTS authority_version_{table}_insert AFTER INSERT ON {table} {bump};
             CREATE TRIGGER IF NOT EXISTS authority_version_{table}_delete AFTER DELETE ON {table} {bump};
             CREATE TRIGGER IF NOT EXISTS authority_version_{table}_update AFTER UPDATE OF {} ON {table} WHEN {changed} {bump};",
            columns.join(", ")
        ))?;
    }
    Ok(())
}
