use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if !super::helpers::has_table(db, "relations")?
        || !super::helpers::has_table(db, "entity_dependencies")?
    {
        return Ok(());
    }
    let rel = super::helpers::columns(db, "relations")?;
    let dep = super::helpers::columns(db, "entity_dependencies")?;
    if !rel.contains("source_entity_id") || !rel.contains("relation_type") {
        return Ok(());
    }
    if !dep.contains("source_entity_id")
        || !dep.contains("dependency_type")
        || !dep.contains("agent_id")
    {
        return Ok(());
    }
    let mut select_parts = vec![
        "id",
        "source_entity_id",
        "target_entity_id",
        "relation_type",
        "strength",
        "created_at",
        "'default'",
        "NULL",
    ];
    let mut col_parts = vec![
        "id",
        "source_entity_id",
        "target_entity_id",
        "dependency_type",
        "strength",
        "created_at",
        "agent_id",
        "aspect_id",
    ];
    if rel.contains("confidence") && dep.contains("confidence") {
        select_parts.push("confidence");
        col_parts.push("confidence");
    }
    if dep.contains("reason") {
        select_parts.push("'extracted'");
        col_parts.push("reason");
    }
    if dep.contains("status") {
        select_parts.push("'active'");
        col_parts.push("status");
    }
    if rel.contains("updated_at") && dep.contains("updated_at") {
        select_parts.push("updated_at");
        col_parts.push("updated_at");
    }
    let select_clause = select_parts.join(", ");
    let cols_clause = col_parts.join(", ");
    db.execute_batch(&format!("INSERT OR IGNORE INTO entity_dependencies ({cols_clause}) SELECT {select_clause} FROM relations WHERE source_entity_id IS NOT NULL AND target_entity_id IS NOT NULL AND relation_type IS NOT NULL"))?;

    Ok(())
}
