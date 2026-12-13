use crate::{Error, Params, Result, Value, executor::Tx, maintenance_contract::*};

pub fn inspect(tx: &mut Tx<'_>, request: &OfflineInspectRequest) -> Result<OfflineInspectResponse> {
    request.scope.validate()?;
    match &request.scope {
        MaintenanceScope::WorkspaceBackup { principal, .. }
        | MaintenanceScope::Agent { principal, .. } => principal.require_workspace()?,
    }
    let catalog = tx.query(
        "SELECT name FROM sqlite_schema WHERE type='table'",
        Params::None,
    )?;
    let has = |name: &str| {
        catalog
            .rows
            .iter()
            .any(|row| row.first().and_then(Value::as_str) == Some(name))
    };
    let schema_kind = if has("memories") {
        let columns = tx.table_columns("memories")?;
        let names = columns
            .rows
            .iter()
            .filter_map(|row| row.get(1).and_then(Value::as_str).map(str::to_owned))
            .collect::<Vec<_>>();
        match crate::migrations::legacy::detect_schema_type(&names) {
            crate::migrations::legacy::SchemaType::Core => MaintenanceSchemaKind::Unified,
            crate::migrations::legacy::SchemaType::Python => MaintenanceSchemaKind::Python,
            crate::migrations::legacy::SchemaType::CliV1 => MaintenanceSchemaKind::CliV1,
            crate::migrations::legacy::SchemaType::Unknown => MaintenanceSchemaKind::Unknown,
        }
    } else if catalog.is_empty() {
        MaintenanceSchemaKind::Empty
    } else {
        MaintenanceSchemaKind::Unknown
    };
    let version = if has("schema_migrations") {
        tx.query(
            "SELECT COALESCE(MAX(version),0) AS version FROM schema_migrations",
            Params::None,
        )?
        .first("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| Error::Invalid("Invalid migration version".into()))?
    } else {
        0
    };
    let latest_version = crate::migrations::runner::latest_version();
    let memory_count = if request.include_memory_count && has("memories") {
        let rows = match &request.scope {
            MaintenanceScope::WorkspaceBackup { .. } => {
                if let Some(agent) = &request.diagnostic_agent_id {
                    if agent.trim().is_empty() {
                        return Err(Error::Invalid("Diagnostic agent required".into()));
                    }
                    let columns = tx.table_columns("memories")?;
                    let has_column = |name: &str| {
                        columns
                            .rows
                            .iter()
                            .any(|r| r.get(1).and_then(Value::as_str) == Some(name))
                    };
                    if matches!(schema_kind, MaintenanceSchemaKind::Unified)
                        && has_column("agent_id")
                    {
                        let deleted = if has_column("is_deleted") {
                            " AND (is_deleted=0 OR is_deleted IS NULL)"
                        } else {
                            ""
                        };
                        tx.query(
                            &format!(
                                "SELECT COUNT(*) AS count FROM memories WHERE COALESCE(NULLIF(agent_id,''),'default')=?{deleted}"
                            ),
                            Params::Positional(&[agent.as_str().into()]),
                        )?
                    } else {
                        tx.query("SELECT COUNT(*) AS count FROM memories", Params::None)?
                    }
                } else {
                    tx.query("SELECT COUNT(*) AS count FROM memories", Params::None)?
                }
            }
            MaintenanceScope::Agent {
                agent_id,
                project,
                session_key,
                visibility,
                ..
            } => {
                if !matches!(schema_kind, MaintenanceSchemaKind::Unified) {
                    return Err(Error::Invalid(
                        "Agent-scoped inspection requires unified schema".into(),
                    ));
                }
                let visibility = match visibility {
                    MaintenanceVisibility::Global => "global",
                    MaintenanceVisibility::Private => "private",
                    MaintenanceVisibility::Archived => "archived",
                };
                tx.query("SELECT COUNT(*) AS count FROM memories WHERE agent_id=?1 AND project IS ?2 AND (?3 IS NULL OR source_id IN (?3,'session:'||?3)) AND visibility=?4 AND is_deleted=0", Params::Positional(&[Value::from(agent_id.as_str()), project.as_deref().map(Value::from).unwrap_or(Value::Null), session_key.as_deref().map(Value::from).unwrap_or(Value::Null), Value::from(visibility)]))?
            }
        };
        Some(
            u64::try_from(
                rows.first("count")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| Error::Invalid("Missing memory count".into()))?,
            )
            .map_err(|_| Error::Invalid("Invalid memory count".into()))?,
        )
    } else if request.include_memory_count {
        return Err(Error::Invalid("memories table not found".into()));
    } else {
        None
    };
    Ok(OfflineInspectResponse {
        current: matches!(schema_kind, MaintenanceSchemaKind::Unified)
            && version == i64::from(latest_version),
        schema_kind,
        user_version: u32::try_from(tx.user_version()?)
            .map_err(|_| Error::Invalid("Invalid user version".into()))?,
        latest_version,
        memory_count,
    })
}
