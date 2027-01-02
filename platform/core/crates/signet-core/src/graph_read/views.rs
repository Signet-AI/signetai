use crate::isolation_contract::RequestedReach;
use crate::isolation_scope::{Compartments, ReadScope};
use crate::read_scope::{ScopeColumns, ScopeKind, ScopePredicate, scope_kind_sql};
use crate::{Result, Value};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum View {
    Memories,
    Mentions,
    Entities,
    Aliases,
    Aspects,
    Attributes,
    Dependencies,
    Assertions,
    Contradictions,
}

struct Table {
    name: &'static str,
    key: &'static str,
    kind: &'static str,
    scope: ScopeKind,
    session: Option<&'static str>,
    source: Option<&'static str>,
    derived: bool,
    parent: Option<(&'static Table, &'static str)>,
}

const DERIVED: Table = Table {
    name: "",
    key: "id",
    kind: "",
    scope: ScopeKind::Derived,
    session: None,
    source: Some("source_id"),
    derived: true,
    parent: None,
};
const EVIDENCE: Table = Table {
    scope: ScopeKind::Evidence,
    session: Some("session_key"),
    derived: false,
    ..DERIVED
};
const MEMORIES: Table = Table {
    name: "memories",
    kind: "memory",
    scope: ScopeKind::Memory,
    ..DERIVED
};
const ENTITIES: Table = Table {
    name: "entities",
    kind: "entity",
    ..DERIVED
};
const ASPECTS: Table = Table {
    name: "entity_aspects",
    kind: "aspect",
    source: None,
    parent: Some((&ENTITIES, "entity_id")),
    ..DERIVED
};
const ATTRIBUTES: Table = Table {
    name: "entity_attributes",
    kind: "attribute",
    parent: Some((&ASPECTS, "aspect_id")),
    ..DERIVED
};
const DEPENDENCIES: Table = Table {
    name: "entity_dependencies",
    kind: "dependency",
    ..DERIVED
};
const ASSERTIONS: Table = Table {
    name: "epistemic_assertions",
    kind: "assertion",
    ..DERIVED
};
const CONTRADICTIONS: Table = Table {
    name: "ontology_contradictions",
    kind: "contradiction",
    source: None,
    ..DERIVED
};
const PROPOSALS: Table = Table {
    name: "ontology_proposals",
    kind: "proposal",
    ..DERIVED
};
const TRANSCRIPTS: Table = Table {
    name: "session_transcripts",
    key: "session_key",
    kind: "transcript",
    ..EVIDENCE
};
const SUMMARIES: Table = Table {
    name: "session_summaries",
    kind: "summary",
    source: None,
    ..EVIDENCE
};
const ARTIFACTS: Table = Table {
    name: "memory_artifacts",
    key: "source_path",
    kind: "artifact",
    ..EVIDENCE
};

impl Table {
    fn access(&self, alias: &str, scope: &ReadScope) -> Result<ScopePredicate> {
        scope_kind_sql(
            alias,
            scope,
            self.scope,
            &ScopeColumns {
                memory: Some((self.scope == ScopeKind::Memory).then_some("id")),
                session: Some(self.session),
                source: Some(self.source),
                ..ScopeColumns::default()
            },
        )
    }

    fn admitted(&self, alias: &str, scope: &ReadScope) -> Result<ScopePredicate> {
        let mut admitted = self.access(alias, scope)?;
        if self.derived {
            append(&mut admitted, citations(alias, scope, self.kind)?);
        }
        Ok(admitted)
    }

    fn readable(&self, alias: &str, matching: &str, scope: &ReadScope) -> Result<ScopePredicate> {
        let mut readable = self.admitted(alias, scope)?;
        if let Some((parent, key)) = self.parent {
            let parent_alias = format!("{alias}_parent");
            let visible = parent.readable(
                &parent_alias,
                &format!("{parent_alias}.id={alias}.{key}"),
                scope,
            )?;
            append(&mut readable, wrap(" AND ", visible, ""));
        }
        Ok(wrap(
            &format!(
                "EXISTS(SELECT 1 FROM main.{} {alias} WHERE {matching}",
                self.name
            ),
            readable,
            ")",
        ))
    }
}

fn text(sql: impl Into<String>) -> ScopePredicate {
    ScopePredicate {
        sql: sql.into(),
        params: Vec::new(),
    }
}

fn append(to: &mut ScopePredicate, part: ScopePredicate) {
    to.sql.push_str(&part.sql);
    to.params.extend(part.params);
}

fn wrap(before: &str, part: ScopePredicate, after: &str) -> ScopePredicate {
    ScopePredicate {
        sql: format!("{before}{}{after}", part.sql),
        params: part.params,
    }
}

fn join(parts: Vec<ScopePredicate>, separator: &str) -> ScopePredicate {
    let mut joined = text("");
    for (index, part) in parts.into_iter().enumerate() {
        if index > 0 {
            joined.sql.push_str(separator);
        }
        append(&mut joined, part);
    }
    joined
}

fn citations(alias: &str, scope: &ReadScope, kind: &str) -> Result<ScopePredicate> {
    if scope.in_flight_user_id().is_none()
        && matches!(scope.reach(), RequestedReach::All)
        && *scope.compartments() == Compartments::All
        && scope.projects().is_none()
    {
        return Ok(text(""));
    }
    let cited_memories = Table {
        session: Some("source_id"),
        ..MEMORIES
    };
    let hidden = [
        &cited_memories,
        &TRANSCRIPTS,
        &ARTIFACTS,
        &SUMMARIES,
        &ATTRIBUTES,
    ]
    .into_iter()
    .map(|table| {
        Ok(wrap(
            &format!(
                "WHEN citation.kind='{}' THEN NOT EXISTS(SELECT 1 FROM main.{} cited WHERE cited.{}=citation.id AND cited.agent_id=citation.agent_id",
                table.kind, table.name, table.key
            ),
            table.access("cited", scope)?,
            ")",
        ))
    })
    .collect::<Result<Vec<_>>>()?;
    let mut citations = ScopePredicate {
        sql: format!(
            " AND NOT EXISTS(WITH RECURSIVE cited_evidence(kind,id,agent_id) AS (SELECT evidence_kind,evidence_id,agent_id FROM main.evidence_citations INDEXED BY sqlite_autoindex_evidence_citations_1 WHERE derived_kind=? AND derived_id={alias}.id AND agent_id={alias}.agent_id UNION SELECT child.evidence_kind,child.evidence_id,child.agent_id FROM main.evidence_citations child INDEXED BY sqlite_autoindex_evidence_citations_1 JOIN cited_evidence parent ON child.derived_kind=parent.kind AND child.derived_id=parent.id AND child.agent_id=parent.agent_id) SELECT 1 FROM cited_evidence citation WHERE CASE "
        ),
        params: vec![kind.into()],
    };
    append(&mut citations, wrap("", join(hidden, " "), " ELSE 1 END)"));
    Ok(citations)
}

fn pointer(column: &str, target: &Table, scope: &ReadScope) -> Result<ScopePredicate> {
    let hidden = if column == "version_root_id" {
        "r.id"
    } else {
        "NULL"
    };
    let matching = format!("pointer_target.{}=r.{column}", target.key);
    Ok(wrap(
        "CASE WHEN ",
        target.readable("pointer_target", &matching, scope)?,
        &format!(" THEN r.{column} ELSE {hidden} END AS {column}"),
    ))
}

fn source_pointer(scope: &ReadScope) -> Result<ScopePredicate> {
    let cases = [&MEMORIES, &TRANSCRIPTS, &SUMMARIES, &ARTIFACTS]
        .into_iter()
        .map(|target| {
            let matching = format!("source_target.{}=r.source_id", target.key);
            Ok(wrap(
                &format!("WHEN r.source_kind='{}' AND ", target.kind),
                target.readable("source_target", &matching, scope)?,
                " THEN r.source_id",
            ))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(wrap(
        "CASE ",
        join(cases, " "),
        " ELSE NULL END AS source_id",
    ))
}

fn evidence(column: &str, scope: &ReadScope) -> Result<ScopePredicate> {
    const KEY: &str = "LOWER(REPLACE(CAST(field.key AS TEXT),'_',''))";
    let origin = |name: &str| format!("json_extract(r.{column},field.parent_path||'.{name}')");
    let origins = ["source_kind", "sourceKind", "kind"].map(origin).join(",");
    let reference = format!("{KEY} IN ('sourceid','sourceref','reference','id')");
    let readable = [
        (&MEMORIES, format!("{KEY} GLOB '*memoryid*'")),
        (&ENTITIES, format!("{KEY} GLOB '*entityid*'")),
        (
            &ATTRIBUTES,
            format!(
                "({KEY} GLOB '*attributeid*' OR {KEY} IN ('supersededby','versionrootid'))"
            ),
        ),
        (&PROPOSALS, format!("{KEY} GLOB '*proposalid*'")),
        (
            &TRANSCRIPTS,
            format!(
                "{KEY} IN ('sessionkey','sessionkeys','sessionid','sessionids','sessiontoken')"
            ),
        ),
        (&SUMMARIES, format!("{KEY} GLOB '*summaryid*'")),
        (
            &ARTIFACTS,
            format!("{KEY} IN ('sourcepath','artifactid','artifactids')"),
        ),
    ]
    .into_iter()
    .map(|(target, named)| {
        let kind = target.kind;
        let matching = format!(
            "json_target.{} IN (CASE WHEN typeof(field.value)='text' THEN field.value END,CASE WHEN field.value GLOB '{kind}:*' THEN substr(field.value,{}) END)",
            target.key,
            kind.len() + 2
        );
        Ok(wrap(
            &format!(
                "(({named} OR field.value GLOB '{kind}:*' OR ({reference} AND COALESCE({origins},{})='{kind}')) AND ",
                origin("type")
            ),
            target.readable("json_target", &matching, scope)?,
            ")",
        ))
    })
    .collect::<Result<Vec<_>>>()?;
    let prefixed = [
        "memory",
        "attribute",
        "entity",
        "proposal",
        "transcript",
        "summary",
        "artifact",
    ]
    .map(|kind| format!("node.value GLOB '{kind}:*'"))
    .join(" OR ");
    Ok(wrap(
        &format!(
            "CASE WHEN NOT json_valid(r.{column}) THEN r.{column} WHEN length(CAST(r.{column} AS BLOB))>65536 THEN 'null' ELSE (WITH RECURSIVE
nodes AS (SELECT key,value,type,id,parent,fullkey,path FROM json_tree(r.{column})),
fields AS (SELECT ROW_NUMBER() OVER(ORDER BY node.fullkey) AS n,node.fullkey AS path,node.value,CASE WHEN parent.type='array' THEN parent.key ELSE node.key END AS key,CASE WHEN parent.type='array' THEN parent.path ELSE node.path END AS parent_path,CASE WHEN parent.type='array' THEN parent.parent ELSE node.parent END AS parent_order FROM nodes node LEFT JOIN nodes parent ON parent.id=node.parent WHERE node.type IN ('text','integer') AND (node.key IN ('id','reference','sourceRef','source_ref','parent','child','sourcePath','source_path','sessionKey','session_key') OR node.key GLOB '*_id' OR node.key GLOB '*Id' OR parent.key GLOB '*_ids' OR parent.key GLOB '*Ids' OR {prefixed})),
checked AS MATERIALIZED (SELECT field.*,("
        ),
        join(readable, " OR "),
        &format!(
            ") AS readable,({KEY} IN ('memoryid','memoryids') OR field.value GLOB 'memory:*' OR ({reference} AND COALESCE({origins})='memory')) AS memory_field FROM fields field),
safe(n,value,drops) AS (SELECT 0,r.{column},'[]' WHERE (SELECT COUNT(*) FROM fields)<=128 UNION ALL SELECT safe.n+1,CASE WHEN field.readable THEN safe.value WHEN field.memory_field THEN json_set(safe.value,field.parent_path,NULL) ELSE json_set(safe.value,field.path,NULL) END,CASE WHEN NOT field.readable AND field.memory_field THEN json_insert(safe.drops,'$[#]',json_object('path',field.parent_path,'position',field.parent_order)) ELSE safe.drops END FROM safe JOIN checked field ON field.n=safe.n+1),
final AS (SELECT value,drops FROM safe ORDER BY n DESC LIMIT 1),
removed AS (SELECT DISTINCT json_extract(item.value,'$.path') AS path,json_extract(item.value,'$.position') AS position FROM final,json_each(final.drops) item),
paths AS (SELECT ROW_NUMBER() OVER(ORDER BY position DESC,path DESC) AS n,path FROM removed),
pruned(n,value) AS (SELECT 0,value FROM final UNION ALL SELECT pruned.n+1,COALESCE(json_remove(pruned.value,paths.path),'null') FROM pruned JOIN paths ON paths.n=pruned.n+1)
SELECT CASE (SELECT COUNT(*)<=128 AND COUNT(*)=COUNT(CASE WHEN readable THEN 1 END) FROM checked) WHEN 1 THEN r.{column} ELSE (SELECT value FROM pruned ORDER BY n DESC LIMIT 1) END) END AS {column}"
        ),
    ))
}

fn projection(view: View, record: bool, scope: &ReadScope) -> Result<ScopePredicate> {
    let (facts, details) = match view {
        View::Memories => ("r.id,r.is_deleted", ""),
        View::Mentions | View::Aliases | View::Contradictions => ("r.*", ""),
        View::Entities => (
            "r.id,r.name,r.canonical_name,r.entity_type,r.agent_id,r.description,r.pinned,r.pinned_at,r.status,r.updated_at,(SELECT COUNT(DISTINCT mention.memory_id) FROM main.memory_entity_mentions mention JOIN memories memory ON memory.id=mention.memory_id WHERE mention.entity_id=r.id AND COALESCE(memory.is_deleted,0)=0) AS mentions",
            "r.person_user_id,r.archived_at,r.archived_by,r.archive_reason,r.created_at",
        ),
        View::Aspects => (
            "r.id,r.entity_id,r.agent_id,r.name,r.canonical_name,r.weight,r.status,r.updated_at",
            "r.archived_at,r.archived_by,r.archive_reason,r.created_at",
        ),
        View::Attributes => (
            "r.id,r.aspect_id,r.agent_id,r.kind,r.content,r.importance,r.updated_at,r.claim_key,r.group_key",
            "r.normalized_content,r.confidence,r.source_kind,r.source_path,r.source_root,r.archived_at,r.archived_by,r.archive_reason,r.occurred_start,r.occurred_end,r.valid_from,r.valid_until,r.time_precision,r.created_at",
        ),
        View::Assertions => (
            "r.id,r.agent_id,r.subject_entity_id,r.claim_attribute_id,r.predicate,r.content,r.normalized_content,r.speaker,r.asserted_at,r.confidence,r.source_kind,r.source_path,r.source_root,r.status,r.archived_at,r.archived_by,r.archive_reason,r.created_by,r.created_at,r.updated_at",
            "",
        ),
        View::Dependencies => (
            "r.id,r.source_entity_id,r.target_entity_id,r.agent_id,r.dependency_type,r.strength,r.reason,r.status,r.created_at,r.updated_at",
            "COALESCE(r.confidence,0.7) AS confidence,r.archived_at,r.archived_by,r.archive_reason,r.source_kind,r.source_path,r.source_root",
        ),
    };
    let mut parts = vec![text(facts)];
    match view {
        View::Attributes => parts.extend([
            pointer("memory_id", &MEMORIES, scope)?,
            wrap(
                "CASE WHEN r.status='superseded' AND r.superseded_by IS NOT NULL AND NOT ",
                ATTRIBUTES.readable("replacement", "replacement.id=r.superseded_by", scope)?,
                " THEN 'active' ELSE r.status END AS status",
            ),
        ]),
        View::Dependencies => parts.push(pointer("aspect_id", &ASPECTS, scope)?),
        View::Assertions => parts.extend([
            evidence("evidence", scope)?,
            source_pointer(scope)?,
            pointer("supersedes_assertion_id", &ASSERTIONS, scope)?,
        ]),
        _ => {}
    }
    if !record {
        return Ok(join(parts, ","));
    }
    parts.extend([
        text(details),
        pointer("proposal_id", &PROPOSALS, scope)?,
        evidence("proposal_evidence", scope)?,
    ]);
    if matches!(view, View::Attributes | View::Dependencies) {
        parts.push(source_pointer(scope)?);
    }
    if matches!(view, View::Attributes) {
        let mut versions = wrap(
            "(SELECT COUNT(*) FROM main.entity_attributes version WHERE (version.version_root_id=COALESCE(r.version_root_id,r.id) OR (version.version_root_id IS NULL AND version.id=COALESCE(r.version_root_id,r.id))) AND version.version<=r.version",
            ATTRIBUTES.admitted("version", scope)?,
            " AND ",
        );
        let parent = "version_parent.id=version.aspect_id";
        append(
            &mut versions,
            ASPECTS.readable("version_parent", parent, scope)?,
        );
        parts.extend([
            wrap("", versions, ") AS version"),
            pointer("superseded_by", &ATTRIBUTES, scope)?,
            pointer("version_root_id", &ATTRIBUTES, scope)?,
            pointer("previous_attribute_id", &ATTRIBUTES, scope)?,
        ]);
    }
    Ok(join(parts, ","))
}

fn view(view: View, record: bool, scope: &ReadScope) -> Result<ScopePredicate> {
    let child = Table {
        source: None,
        derived: false,
        ..DERIVED
    };
    let (name, table, relation) = match view {
        View::Memories => ("memories", &MEMORIES, ""),
        View::Mentions => (
            "memory_entity_mentions",
            &child,
            " AND EXISTS(SELECT 1 FROM entities p WHERE p.id=r.entity_id) AND EXISTS(SELECT 1 FROM memories p WHERE p.id=r.memory_id)",
        ),
        View::Entities => ("entities", &ENTITIES, ""),
        View::Aliases => (
            "entity_aliases",
            &child,
            " AND EXISTS(SELECT 1 FROM entities p WHERE p.id=r.entity_id AND p.agent_id=r.agent_id)",
        ),
        View::Aspects => (
            "entity_aspects",
            &ASPECTS,
            " AND EXISTS(SELECT 1 FROM entities p WHERE p.id=r.entity_id AND p.agent_id=r.agent_id)",
        ),
        View::Attributes => (
            "entity_attributes",
            &ATTRIBUTES,
            " AND EXISTS(SELECT 1 FROM entity_aspects p WHERE p.id=r.aspect_id AND p.agent_id=r.agent_id)",
        ),
        View::Dependencies => (
            "entity_dependencies",
            &DEPENDENCIES,
            " AND EXISTS(SELECT 1 FROM entities p WHERE p.id=r.source_entity_id AND p.agent_id=r.agent_id) AND EXISTS(SELECT 1 FROM entities p WHERE p.id=r.target_entity_id AND p.agent_id=r.agent_id)",
        ),
        View::Assertions => (
            "epistemic_assertions",
            &ASSERTIONS,
            " AND EXISTS(SELECT 1 FROM entities p WHERE p.id=r.subject_entity_id AND p.agent_id=r.agent_id) AND (r.claim_attribute_id IS NULL OR EXISTS(SELECT 1 FROM entity_attributes p WHERE p.id=r.claim_attribute_id AND p.agent_id=r.agent_id))",
        ),
        View::Contradictions => (
            "ontology_contradictions",
            &CONTRADICTIONS,
            " AND EXISTS(SELECT 1 FROM entity_attributes p WHERE p.id=r.left_attribute_id AND p.agent_id=r.agent_id) AND EXISTS(SELECT 1 FROM entity_attributes p WHERE p.id=r.right_attribute_id AND p.agent_id=r.agent_id)",
        ),
    };
    let mut sql = wrap(
        &format!("{name} AS NOT MATERIALIZED (SELECT "),
        projection(view, record, scope)?,
        &format!(" FROM main.{name} r WHERE 1{relation}"),
    );
    append(&mut sql, wrap("", table.admitted("r", scope)?, ")"));
    Ok(sql)
}

pub(super) fn scoped(
    scope: &ReadScope,
    views: &[View],
    record: Option<View>,
) -> Result<ScopePredicate> {
    let views = views
        .iter()
        .map(|name| view(*name, record == Some(*name), scope))
        .collect::<Result<Vec<_>>>()?;
    Ok(join(views, ","))
}

pub(super) fn owned(agent_id: &str) -> ScopePredicate {
    let views = [ENTITIES, ASPECTS, ATTRIBUTES, DEPENDENCIES].map(|table| ScopePredicate {
        sql: format!(
            "{0} AS NOT MATERIALIZED (SELECT * FROM main.{0} WHERE agent_id=?)",
            table.name
        ),
        params: vec![Value::from(agent_id)],
    });
    join(views.into(), ",")
}
