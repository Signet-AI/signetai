pub mod types;
mod views;

use types::*;

use crate::entity_quality::lowercase_words;
use crate::executor::Tx;
use crate::isolation_authorization::{Authority, AuthorityKind, require_principal_in_tx};
use crate::isolation_content::{count as counted, decode, decode_one};
use crate::isolation_contract::{
    IsolationCredentialKind, IsolationErrorCode, IsolationPrincipal, IsolationRole, ReaderInput,
};
use crate::isolation_scope::{ReadScope, resolve_scope_in_tx, without_idle_in_flight_in_tx};
use crate::memory_heads::ecmascript_space;
use crate::read_scope::ScopePredicate;
use crate::{Error, Params, Result, Rows, Value};
use views::View::{self, *};

const ENTITY: &[View] = &[Memories, Entities];
const ASPECT: &[View] = &[Memories, Entities, Aspects];
const ATTRIBUTE: &[View] = &[Memories, Entities, Aspects, Attributes];
const LINK: &[View] = &[Memories, Entities, Dependencies];
const GRAPH: &[View] = &[Memories, Entities, Aspects, Attributes, Dependencies];
const ASSERTION: &[View] = &[Memories, Entities, Aspects, Attributes, Assertions];
const CONTRADICTION: &[View] = &[Memories, Entities, Aspects, Attributes, Contradictions];
const ASSERTION_ROWS: &str = "FROM epistemic_assertions a JOIN entities e ON e.id=a.subject_entity_id AND e.agent_id=a.agent_id";
const STATS: &[View] = &[
    Memories,
    Entities,
    Mentions,
    Aspects,
    Attributes,
    Dependencies,
];
const ASPECT_COUNTS: &str = "COUNT(DISTINCT CASE WHEN attr.kind='attribute' AND attr.status='active' THEN attr.id END) AS attribute_count,
    COUNT(DISTINCT CASE WHEN attr.kind='constraint' AND attr.status='active' THEN attr.id END) AS constraint_count";

const TREE_CLAIMS: &str = ",
    claim_stats AS (
        SELECT ea.aspect_id,COALESCE(ea.group_key,'general') AS group_key,ea.claim_key,
            COUNT(DISTINCT CASE WHEN ea.kind='attribute' THEN ea.id END) AS attribute_count,
            COUNT(DISTINCT CASE WHEN ea.kind='constraint' THEN ea.id END) AS constraint_count,
            COUNT(DISTINCT CASE WHEN ea.status='active' THEN ea.id END) AS active_count,
            COUNT(DISTINCT CASE WHEN ea.status='superseded' THEN ea.id END) AS superseded_count,
            MAX(ea.updated_at) AS latest_updated_at
        FROM entity_attributes ea JOIN selected_groups sg ON sg.aspect_id=ea.aspect_id AND sg.group_key=COALESCE(ea.group_key,'general')
        WHERE ea.aspect_id IN (SELECT aspect_id FROM selected_aspects) AND ea.claim_key IS NOT NULL AND ea.status!='deleted'
        GROUP BY ea.aspect_id,COALESCE(ea.group_key,'general'),ea.claim_key
    ),
    claim_previews AS (
        SELECT aspect_id,group_key,claim_key,content FROM (
            SELECT ea.aspect_id,COALESCE(ea.group_key,'general') AS group_key,ea.claim_key,ea.content,
                ROW_NUMBER() OVER(PARTITION BY ea.aspect_id,COALESCE(ea.group_key,'general'),ea.claim_key ORDER BY ea.importance DESC,ea.updated_at DESC,ea.id ASC) AS preview_rank
            FROM entity_attributes ea JOIN selected_groups sg ON sg.aspect_id=ea.aspect_id AND sg.group_key=COALESCE(ea.group_key,'general')
            WHERE ea.aspect_id IN (SELECT aspect_id FROM selected_aspects) AND ea.claim_key IS NOT NULL AND ea.status='active'
        ) WHERE preview_rank=1
    ),
    ranked_claims AS (
        SELECT claim_stats.*,claim_previews.content AS preview,
            ROW_NUMBER() OVER(PARTITION BY claim_stats.aspect_id,claim_stats.group_key ORDER BY claim_stats.active_count DESC,claim_stats.latest_updated_at DESC,claim_stats.claim_key ASC) AS claim_rank
        FROM claim_stats LEFT JOIN claim_previews ON claim_previews.aspect_id=claim_stats.aspect_id
            AND claim_previews.group_key=claim_stats.group_key AND claim_previews.claim_key=claim_stats.claim_key
    ),
    prioritized_claims AS (
        SELECT rc.*,ROW_NUMBER() OVER(ORDER BY rc.claim_rank ASC,sg.aspect_rank ASC,sg.group_rank ASC,rc.claim_key ASC) AS response_rank
        FROM ranked_claims rc JOIN selected_groups sg ON sg.aspect_id=rc.aspect_id AND sg.group_key=rc.group_key
        WHERE rc.claim_rank<=?
    ),
    budgeted_claims AS (SELECT * FROM prioritized_claims WHERE response_rank<=?)";

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TreeRow {
    aspect_rank: usize,
    #[serde(flatten)]
    group: EntityGroupSummary,
    claim: Option<String>,
}

struct Graph<'a, 'c> {
    tx: &'a mut Tx<'c>,
    scope: ReadScope,
}

fn reader_scope(tx: &mut Tx<'_>, reader: &ReaderInput) -> Result<(ReadScope, Authority)> {
    let mut reader = reader.clone();
    if let IsolationPrincipal::Legacy { credential, .. } = &mut reader.principal
        && credential.kind == IsolationCredentialKind::Token
    {
        credential.id = serde_json::Value::from(credential.id.as_str()).to_string();
    }
    let authority = require_principal_in_tx(tx, &reader.principal, Some(&reader.now))?;
    let legacy_administrator = authority.kind() == AuthorityKind::Legacy
        && authority.role() == IsolationRole::Admin
        && !authority.organization_mode();
    let named_projects = reader.projects.take_if(|_| legacy_administrator);
    let mut scope = resolve_scope_in_tx(tx, &authority, &reader)?;
    if let Some(projects) = named_projects {
        scope = scope.in_projects(projects);
    }
    Ok((without_idle_in_flight_in_tx(tx, scope)?, authority))
}

pub fn graph_read(tx: &mut Tx<'_>, request: &GraphReadRequest) -> Result<GraphReadResponse> {
    use GraphRead as R;
    use GraphReadResponse as O;
    let (scope, authority) = reader_scope(tx, &request.reader)?;
    let mut graph = Graph { tx, scope };
    Ok(match &request.read {
        R::Entities {
            r#type,
            query,
            limit,
            offset,
        } => O::Entities(graph.entities(r#type.as_deref(), query.as_deref(), *limit, *offset)?),
        R::Entity { id } => O::Entity(graph.detail(id)?),
        R::EntityByName { name } => O::EntityByName(match graph.resolve(name)? {
            Some(entity) => graph.detail(&entity.id)?,
            None => None,
        }),
        R::ResolveEntity { name } => O::ResolveEntity(graph.resolve(name)?),
        R::Pinned => O::Pinned(decode(
            &graph.rows(
                ENTITY,
                None,
                " SELECT id,name,COALESCE(pinned_at,'') AS pinned_at FROM entities e
                WHERE pinned=1 AND COALESCE(status,'active')='active'
                ORDER BY e.pinned_at DESC,updated_at DESC,name ASC",
                Vec::new(),
            )?,
            &[],
        )?),
        R::Aliases { entity_id, status } => {
            let (clause, status) = filter("status", *status)?;
            let mut args = vec![entity_id.as_str().into()];
            args.extend(status);
            O::Aliases(decode(
                &graph.rows(
                    &[Memories, Entities, Aliases],
                    None,
                    &format!(
                        " SELECT * FROM entity_aliases WHERE entity_id=?{clause} ORDER BY status ASC,alias ASC"
                    ),
                    args,
                )?,
                &[],
            )?)
        }
        R::Aspects { entity_id } => O::Aspects(graph.aspects(entity_id)?),
        R::AspectsByName { entity } => O::AspectsByName(match graph.entity_named(entity)? {
            Some(entity) => Some(EntityAspects {
                items: graph.aspects(&entity.id)?,
                entity,
            }),
            None => None,
        }),
        R::Tree { entity, limits } => O::Tree(graph.tree(entity, limits)?),
        R::Groups { entity, aspect } => O::Groups(graph.groups(entity, aspect)?),
        R::Claims {
            entity,
            aspect,
            group,
            limit,
            offset,
        } => O::Claims(graph.claims(entity, aspect, group, *limit, *offset)?),
        R::ClaimAttributes {
            entity,
            aspect,
            group,
            claim,
            kind,
            status,
            limit,
            offset,
        } => {
            let Some((entity, aspect)) = graph.path(entity, aspect)? else {
                return Ok(O::ClaimAttributes(None));
            };
            let claim = key(claim);
            let items = if claim.is_empty() {
                Vec::new()
            } else {
                graph.attributes(
                    "FROM entity_attributes ea WHERE ea.aspect_id=? AND COALESCE(ea.group_key,'general')=? AND ea.claim_key=?",
                    vec![aspect.id.as_str().into(), group_key(group), claim.into()],
                    (filter("ea.kind", *kind)?, filter("ea.status", *status)?),
                    "ea.created_at DESC,ea.importance DESC",
                    (*limit, *offset),
                )?
            };
            O::ClaimAttributes(Some(ClaimAttributes {
                entity,
                aspect,
                items,
            }))
        }
        R::Attributes {
            entity_id,
            aspect_id,
            kind,
            status,
            limit,
            offset,
        } => O::Attributes(graph.attributes(
            "FROM entity_attributes ea
            JOIN entity_aspects asp ON asp.id=ea.aspect_id
            JOIN entities e ON e.id=asp.entity_id AND e.agent_id=asp.agent_id
            WHERE asp.entity_id=? AND asp.id=? AND COALESCE(e.status,'active')='active' AND COALESCE(asp.status,'active')='active'",
            vec![entity_id.as_str().into(), aspect_id.as_str().into()],
            (filter("ea.kind", *kind)?, filter("ea.status", *status)?),
            "ea.importance DESC,ea.created_at DESC",
            (*limit, *offset),
        )?),
        R::Links {
            entity_id,
            direction,
        } => O::Links(graph.links(entity_id, *direction)?),
        R::Link { id } => O::Link(decode_one(
            &graph.rows(
                LINK,
                Some(Dependencies),
                " SELECT * FROM entity_dependencies WHERE id=?",
                vec![id.as_str().into()],
            )?,
            &[],
        )?),
        R::Assertions(filter) => O::Assertions(graph.assertions(filter)?),
        R::Assertion { agent_id, id } => O::Assertion(
            graph
                .assertion_rows("a.id=? AND a.agent_id=?", vec![id.as_str().into(), agent_id.as_str().into()])?
                .pop(),
        ),
        R::Contradictions(filter) => O::Contradictions(graph.contradictions(filter)?),
        R::Contradiction { agent_id, id } => O::Contradiction(decode_one(
            &graph.rows(
                CONTRADICTION,
                None,
                " SELECT c.* FROM ontology_contradictions c WHERE c.id=? AND c.agent_id=?",
                vec![id.as_str().into(), agent_id.as_str().into()],
            )?,
            &[],
        )?),
        R::Stats => {
            let views = views::scoped(&graph.scope, STATS, None)?;
            O::Stats(graph.stats(views, &request.reader.now)?)
        }
        R::WorkspaceStats { agent_id } => {
            if !authority.local() {
                return Err(Error::Isolation(IsolationErrorCode::Permission));
            }
            O::WorkspaceStats(graph.stats(views::owned(agent_id), &request.reader.now)?)
        }
    })
}

fn key(name: &str) -> String {
    lowercase_words(name).replace(' ', "_")
}

fn group_key(group: &str) -> Value {
    Some(key(group))
        .filter(|group| !group.is_empty())
        .unwrap_or_else(|| "general".into())
        .into()
}

fn escape_like(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

struct Matching {
    sql: String,
    args: Vec<Value>,
}

impl Matching {
    fn new(test: &str, value: &str) -> Self {
        Self {
            sql: test.into(),
            args: vec![value.into()],
        }
    }

    fn add(&mut self, (clause, value): Filter) {
        self.sql.push_str(&clause);
        self.args.extend(value);
    }

    fn page(mut self, order: &str, limit: u32, offset: i64) -> (String, Vec<Value>) {
        self.args.extend([i64::from(limit).into(), offset.into()]);
        (
            format!("{} ORDER BY {order} LIMIT +? OFFSET ?", self.sql),
            self.args,
        )
    }
}

type Filter = (String, Option<Value>);

fn filter<T: serde::Serialize>(column: &str, value: Option<T>) -> Result<Filter> {
    let Some(value) = value else {
        return Ok((String::new(), None));
    };
    let value = serde_json::to_value(value).map_err(|error| Error::Invalid(error.to_string()))?;
    Ok((
        format!(" AND {column}=?"),
        value.as_str().map(|name| name.into()),
    ))
}

pub(crate) fn named_entity(name: &str) -> Option<(String, Vec<Value>)> {
    const CANONICAL: &str = "COALESCE(canonical_name,LOWER(name))";
    let exact = lowercase_words(name);
    if exact.is_empty() {
        return None;
    }
    let starts = format!("{}%", escape_like(&exact));
    let contains = format!("%{starts}");
    let matches = ["=?", " LIKE ? ESCAPE '\\'", " LIKE ? ESCAPE '\\'"]
        .iter()
        .flat_map(|test| [format!("{CANONICAL}{test}"), format!("LOWER(name){test}")])
        .collect::<Vec<_>>();
    let ranks = matches
        .iter()
        .enumerate()
        .map(|(rank, test)| format!("WHEN {test} THEN {rank}"))
        .collect::<Vec<_>>()
        .join(" ");
    let args = [&exact, &exact, &starts, &starts, &contains, &contains]
        .map(|pattern| Value::from(pattern.as_str()));
    Some((
        format!(
            "SELECT id,name,{CANONICAL} AS canonical_name,entity_type,description,mentions,updated_at,CASE {ranks} END AS match_rank
            FROM entities WHERE COALESCE(status,'active')='active' AND ({})
            ORDER BY match_rank ASC,mentions DESC",
            matches.join(" OR ")
        ),
        args.iter().chain(&args).cloned().collect(),
    ))
}

impl Graph<'_, '_> {
    fn rows(
        &mut self,
        views: &[View],
        record: Option<View>,
        sql: &str,
        args: Vec<Value>,
    ) -> Result<Rows> {
        let views = views::scoped(&self.scope, views, record)?;
        self.query(views, sql, args)
    }

    fn query(&mut self, views: ScopePredicate, sql: &str, args: Vec<Value>) -> Result<Rows> {
        let mut params = views.params;
        params.extend(args);
        self.tx.query(
            &format!("WITH {}{sql}", views.sql),
            Params::Positional(&params),
        )
    }

    fn tie_order(&self) -> &'static str {
        if self.scope.organization_mode() {
            "name ASC,id ASC"
        } else {
            "updated_at DESC,name ASC"
        }
    }

    fn resolve(&mut self, name: &str) -> Result<Option<ResolvedNamedEntity>> {
        let Some((matching, args)) = named_entity(name) else {
            return Ok(None);
        };
        let sql = format!(" {matching},{} LIMIT 1", self.tie_order());
        decode_one(&self.rows(ENTITY, None, &sql, args)?, &[])
    }

    fn entity_named(&mut self, name: &str) -> Result<Option<Entity>> {
        let Some((matching, args)) = named_entity(name) else {
            return Ok(None);
        };
        let sql = format!(
            ", named AS MATERIALIZED ({matching},{} LIMIT 1) SELECT e.* FROM named JOIN entities e ON e.id=named.id",
            self.tie_order()
        );
        decode_one(&self.rows(ENTITY, Some(Entities), &sql, args)?, &["pinned"])
    }

    fn path(&mut self, entity: &str, aspect: &str) -> Result<Option<(Entity, EntityAspect)>> {
        let Some(entity) = self.entity_named(entity)? else {
            return Ok(None);
        };
        let name = lowercase_words(aspect);
        if name.is_empty() {
            return Ok(None);
        }
        let aspect = decode_one(
            &self.rows(
                ASPECT,
                Some(Aspects),
                " SELECT * FROM entity_aspects WHERE entity_id=? AND COALESCE(status,'active')='active'
                AND (canonical_name=? OR LOWER(name)=?) ORDER BY weight DESC,updated_at DESC LIMIT 1",
                vec![
                    entity.id.as_str().into(),
                    name.as_str().into(),
                    name.as_str().into(),
                ],
            )?,
            &[],
        )?;
        Ok(aspect.map(|aspect| (entity, aspect)))
    }

    fn entities(
        &mut self,
        entity_type: Option<&str>,
        query: Option<&str>,
        limit: u32,
        offset: i64,
    ) -> Result<Vec<KnowledgeEntityListItem>> {
        const ORDER: &str =
            "ORDER BY e.pinned DESC,e.pinned_at DESC,e.mentions DESC,e.updated_at DESC,e.name ASC";
        let mut conditions = String::from("COALESCE(e.status,'active')='active'");
        let mut args = Vec::new();
        if let Some(entity_type) = entity_type.filter(|value| !value.is_empty()) {
            conditions.push_str(" AND e.entity_type=+?");
            args.push(entity_type.into());
        }
        if let Some(query) = query.filter(|value| !value.is_empty()) {
            conditions.push_str(" AND e.canonical_name LIKE +? ESCAPE '\\'");
            let query = query.trim_matches(ecmascript_space).to_lowercase();
            args.push(format!("%{}%", escape_like(&query)).into());
        }
        args.extend([i64::from(limit).into(), offset.into()]);
        let rows = self.rows(
            GRAPH,
            Some(Entities),
            &format!(
                ", page AS (SELECT e.id FROM entities e WHERE {conditions} {ORDER} LIMIT +? OFFSET ?)
                SELECT e.*,{},
                (SELECT COUNT(*) FROM entity_dependencies dep
                    JOIN entities src ON src.id=dep.source_entity_id AND src.agent_id=dep.agent_id
                    JOIN entities dst ON dst.id=dep.target_entity_id AND dst.agent_id=dep.agent_id
                    WHERE dep.agent_id=e.agent_id AND COALESCE(dep.status,'active')='active'
                    AND COALESCE(src.status,'active')='active' AND COALESCE(dst.status,'active')='active'
                    AND (dep.source_entity_id=e.id OR dep.target_entity_id=e.id)) AS dependency_count
                FROM page p JOIN entities e ON e.id=p.id {ORDER}",
                entity_counts()
            ),
            args,
        )?;
        let entities = decode(&rows, &["pinned"])?;
        Ok(entities
            .into_iter()
            .zip(decode(&rows, &[])?)
            .map(|(entity, counts)| KnowledgeEntityListItem { entity, counts })
            .collect())
    }

    fn detail(&mut self, id: &str) -> Result<Option<KnowledgeEntityDetail>> {
        let linked = |name: &str, own: &str, other: &str| {
            format!(
                "(SELECT COUNT(*) FROM entity_dependencies dep JOIN entities peer ON peer.id=dep.{other} AND peer.agent_id=dep.agent_id
                WHERE dep.agent_id=e.agent_id AND COALESCE(dep.status,'active')='active' AND COALESCE(peer.status,'active')='active'
                AND dep.{own}=e.id) AS {name}_dependency_count"
            )
        };
        let rows = self.rows(
            GRAPH,
            Some(Entities),
            &format!(
                ", detail AS (SELECT e.*,{},{},{} FROM entities e WHERE e.id=? AND COALESCE(e.status,'active')='active')
                SELECT detail.*,incoming_dependency_count+outgoing_dependency_count AS dependency_count FROM detail",
                entity_counts(),
                linked("outgoing", "source_entity_id", "target_entity_id"),
                linked("incoming", "target_entity_id", "source_entity_id"),
            ),
            vec![id.into()],
        )?;
        let (Some(entity), Some(counts), Some(dependencies)) = (
            decode_one(&rows, &["pinned"])?,
            decode_one(&rows, &[])?,
            decode_one(&rows, &[])?,
        ) else {
            return Ok(None);
        };
        let active = |kind: &str| {
            format!(
                "(SELECT COUNT(*) FROM entity_aspects asp CROSS JOIN entity_attributes ea ON ea.aspect_id=asp.id WHERE asp.entity_id=? AND ea.kind='{kind}' AND ea.status='active') AS {kind}_count"
            )
        };
        let density = self.rows(
            GRAPH,
            None,
            &format!(
                " SELECT (SELECT COUNT(*) FROM entity_aspects WHERE entity_id=?) AS aspect_count,{},{},
                (SELECT COUNT(*) FROM entity_dependencies WHERE source_entity_id=? OR target_entity_id=?) AS dependency_count",
                active("attribute"),
                active("constraint")
            ),
            vec![id.into(); 5],
        )?;
        Ok(
            decode_one(&density, &[])?.map(|structural_density| KnowledgeEntityDetail {
                entity,
                counts,
                structural_density,
                dependencies,
            }),
        )
    }

    fn aspect_rows(&mut self, entity_id: &str, counts: &str, limit: i64) -> Result<Rows> {
        self.rows(
            ATTRIBUTE,
            Some(Aspects),
            &format!(
                " SELECT asp.*,{ASPECT_COUNTS}{counts}
                FROM entity_aspects asp LEFT JOIN entity_attributes attr ON attr.aspect_id=asp.id AND attr.agent_id=asp.agent_id
                WHERE asp.entity_id=? AND COALESCE(asp.status,'active')='active'
                GROUP BY asp.id ORDER BY asp.weight DESC,asp.name ASC LIMIT +?"
            ),
            vec![entity_id.into(), limit.into()],
        )
    }

    fn aspects(&mut self, entity_id: &str) -> Result<Vec<AspectWithCounts>> {
        let rows = self.aspect_rows(entity_id, "", -1)?;
        let aspects = decode(&rows, &[])?;
        Ok(aspects
            .into_iter()
            .zip(decode(&rows, &[])?)
            .map(|(aspect, counts)| AspectWithCounts { aspect, counts })
            .collect())
    }

    fn tree(
        &mut self,
        entity: &str,
        limits: &EntityTreeLimits,
    ) -> Result<Option<EntityKnowledgeTree>> {
        let Some(entity) = self.entity_named(entity)? else {
            return Ok(None);
        };
        let rows = self.aspect_rows(
            &entity.id,
            ",COUNT(DISTINCT CASE WHEN attr.status!='deleted' THEN COALESCE(attr.group_key,'general') END) AS group_count,
            COUNT(DISTINCT CASE WHEN attr.status!='deleted' AND attr.claim_key IS NOT NULL THEN COALESCE(attr.group_key,'general')||':'||attr.claim_key END) AS claim_count",
            limits.max_aspects.into(),
        )?;
        let aspects: Vec<EntityAspect> = decode(&rows, &[])?;
        let mut items = aspects
            .into_iter()
            .zip(decode(&rows, &[])?)
            .map(|(aspect, counts)| EntityTreeAspect {
                aspect,
                counts,
                groups: Vec::new(),
            })
            .collect::<Vec<_>>();
        if limits.depth >= 2 && !items.is_empty() {
            self.tree_groups(&mut items, limits)?;
        }
        Ok(Some(EntityKnowledgeTree {
            entity,
            limits: limits.clone(),
            items,
        }))
    }

    fn tree_groups(
        &mut self,
        items: &mut [EntityTreeAspect],
        limits: &EntityTreeLimits,
    ) -> Result<()> {
        let mut args: Vec<Value> = Vec::new();
        for (rank, item) in (0i64..).zip(items.iter()) {
            args.extend([item.aspect.id.as_str().into(), rank.into()]);
        }
        args.push(i64::from(limits.max_groups).into());
        let selected = format!(
            ", selected_aspects(aspect_id,aspect_rank) AS (VALUES {}),
            group_stats AS (
                SELECT sa.aspect_rank,ea.aspect_id,COALESCE(ea.group_key,'general') AS group_key,
                    COUNT(DISTINCT CASE WHEN ea.kind='attribute' AND ea.status='active' THEN ea.id END) AS attribute_count,
                    COUNT(DISTINCT CASE WHEN ea.kind='constraint' AND ea.status='active' THEN ea.id END) AS constraint_count,
                    COUNT(DISTINCT ea.claim_key) AS claim_count,MAX(ea.updated_at) AS latest_updated_at
                FROM selected_aspects sa JOIN entity_attributes ea ON ea.aspect_id=sa.aspect_id
                WHERE ea.status!='deleted'
                GROUP BY sa.aspect_rank,ea.aspect_id,COALESCE(ea.group_key,'general')
            ),
            ranked_groups AS (
                SELECT group_stats.*,ROW_NUMBER() OVER(PARTITION BY aspect_id ORDER BY attribute_count DESC,constraint_count DESC,claim_count DESC,group_key ASC) AS group_rank
                FROM group_stats
            ),
            selected_groups AS (SELECT * FROM ranked_groups WHERE group_rank<=?)",
            vec!["(?,?)"; items.len()].join(",")
        );
        let (claims, claim) = if limits.depth >= 3 {
            args.extend([
                i64::from(limits.max_claims).into(),
                i64::from(limits.max_total_claims).into(),
            ]);
            (
                TREE_CLAIMS,
                "CASE WHEN bc.claim_key IS NOT NULL THEN json_object('claimKey',bc.claim_key,'attributeCount',bc.attribute_count,'constraintCount',bc.constraint_count,'activeCount',bc.active_count,'supersededCount',bc.superseded_count,'latestUpdatedAt',bc.latest_updated_at,'preview',bc.preview) END AS claim
                FROM selected_groups sg LEFT JOIN budgeted_claims bc ON bc.aspect_id=sg.aspect_id AND bc.group_key=sg.group_key
                ORDER BY sg.aspect_rank ASC,sg.group_rank ASC,bc.claim_rank ASC",
            )
        } else {
            (
                "",
                "NULL AS claim FROM selected_groups sg ORDER BY sg.aspect_rank ASC,sg.group_rank ASC",
            )
        };
        let rows = self.rows(
            ATTRIBUTE,
            None,
            &format!(
                "{selected}{claims} SELECT sg.aspect_rank,sg.group_key,sg.attribute_count,sg.constraint_count,sg.claim_count,sg.latest_updated_at,{claim}"
            ),
            args,
        )?;
        for row in decode::<TreeRow>(&rows, &[])? {
            let groups = &mut items[row.aspect_rank].groups;
            if groups.last().map(|last| &last.group.group_key) != Some(&row.group.group_key) {
                groups.push(EntityTreeGroup {
                    group: row.group,
                    claims: Vec::new(),
                    claims_has_more: false,
                });
            }
            let Some(entry) = groups.last_mut() else {
                continue;
            };
            if let Some(claim) = row.claim {
                entry.claims.push(
                    serde_json::from_str(&claim)
                        .map_err(|error| Error::Invalid(error.to_string()))?,
                );
            }
            entry.claims_has_more = (entry.claims.len() as i64) < entry.group.claim_count;
        }
        Ok(())
    }

    fn groups(&mut self, entity: &str, aspect: &str) -> Result<Option<EntityGroups>> {
        let Some((entity, aspect)) = self.path(entity, aspect)? else {
            return Ok(None);
        };
        let rows = self.rows(
            ATTRIBUTE,
            None,
            " SELECT COALESCE(ea.group_key,'general') AS group_key,
                COUNT(DISTINCT CASE WHEN ea.kind='attribute' AND ea.status='active' THEN ea.id END) AS attribute_count,
                COUNT(DISTINCT CASE WHEN ea.kind='constraint' AND ea.status='active' THEN ea.id END) AS constraint_count,
                COUNT(DISTINCT ea.claim_key) AS claim_count,MAX(ea.updated_at) AS latest_updated_at
            FROM entity_attributes ea WHERE ea.aspect_id=? AND ea.status!='deleted'
            GROUP BY COALESCE(ea.group_key,'general')
            ORDER BY attribute_count DESC,constraint_count DESC,group_key ASC",
            vec![aspect.id.as_str().into()],
        )?;
        Ok(Some(EntityGroups {
            entity,
            aspect,
            items: decode(&rows, &[])?,
        }))
    }

    fn claims(
        &mut self,
        entity: &str,
        aspect: &str,
        group: &str,
        limit: u32,
        offset: i64,
    ) -> Result<Option<EntityClaims>> {
        let Some((entity, aspect)) = self.path(entity, aspect)? else {
            return Ok(None);
        };
        let rows = self.rows(
            ATTRIBUTE,
            None,
            " SELECT ea.claim_key,ea.group_key,
                COUNT(DISTINCT CASE WHEN ea.kind='attribute' THEN ea.id END) AS attribute_count,
                COUNT(DISTINCT CASE WHEN ea.kind='constraint' THEN ea.id END) AS constraint_count,
                COUNT(DISTINCT CASE WHEN ea.status='active' THEN ea.id END) AS active_count,
                COUNT(DISTINCT CASE WHEN ea.status='superseded' THEN ea.id END) AS superseded_count,
                MAX(ea.updated_at) AS latest_updated_at,
                (SELECT inner_attr.content FROM entity_attributes inner_attr
                    WHERE inner_attr.aspect_id=ea.aspect_id AND inner_attr.agent_id=ea.agent_id
                    AND COALESCE(inner_attr.group_key,'general')=COALESCE(ea.group_key,'general')
                    AND inner_attr.claim_key=ea.claim_key AND inner_attr.status='active'
                    ORDER BY inner_attr.importance DESC,inner_attr.updated_at DESC LIMIT 1) AS preview
            FROM entity_attributes ea
            WHERE ea.aspect_id=? AND COALESCE(ea.group_key,'general')=? AND ea.claim_key IS NOT NULL AND ea.status!='deleted'
            GROUP BY ea.claim_key,COALESCE(ea.group_key,'general')
            ORDER BY active_count DESC,latest_updated_at DESC,ea.claim_key ASC LIMIT +? OFFSET ?",
            vec![
                aspect.id.as_str().into(),
                group_key(group),
                (i64::from(limit) + 1).into(),
                offset.into(),
            ],
        )?;
        let mut items: Vec<EntityClaimSummary> = decode(&rows, &[])?;
        let has_more = items.len() > limit as usize;
        items.truncate(limit as usize);
        Ok(Some(EntityClaims {
            entity,
            aspect,
            items,
            limit,
            offset,
            has_more,
        }))
    }

    fn attributes(
        &mut self,
        from: &str,
        mut args: Vec<Value>,
        ((kind_clause, kind), (status_clause, status)): (Filter, Filter),
        order: &str,
        (limit, offset): (u32, i64),
    ) -> Result<Vec<EntityAttribute>> {
        args.extend(kind);
        args.extend(status);
        args.extend([i64::from(limit).into(), offset.into()]);
        let sql = format!(
            " SELECT ea.* {from}{kind_clause}{status_clause} ORDER BY {order} LIMIT +? OFFSET ?"
        );
        decode(&self.rows(ATTRIBUTE, Some(Attributes), &sql, args)?, &[])
    }

    fn links(
        &mut self,
        entity_id: &str,
        direction: LinkDirection,
    ) -> Result<Vec<KnowledgeDependencyEdge>> {
        let sides = match direction {
            LinkDirection::Incoming => "dep.target_entity_id=?",
            LinkDirection::Outgoing => "dep.source_entity_id=?",
            LinkDirection::Both => "dep.target_entity_id=? OR dep.source_entity_id=?",
        };
        let args = vec![entity_id.into(); 1 + sides.matches('?').count()];
        let rows = self.rows(
            LINK,
            None,
            &format!(
                " SELECT dep.id,CASE WHEN dep.source_entity_id=? THEN 'outgoing' ELSE 'incoming' END AS direction,dep.dependency_type,dep.strength,dep.aspect_id,dep.reason,
                    dep.source_entity_id,src.name AS source_entity_name,dep.target_entity_id,dst.name AS target_entity_name,dep.created_at,dep.updated_at
                FROM entity_dependencies dep
                JOIN entities src ON src.id=dep.source_entity_id JOIN entities dst ON dst.id=dep.target_entity_id
                WHERE ({sides}) AND COALESCE(dep.status,'active')='active'
                AND COALESCE(src.status,'active')='active' AND COALESCE(dst.status,'active')='active'
                ORDER BY dep.strength DESC,dep.updated_at DESC"
            ),
            args,
        )?;
        decode(&rows, &[])
    }

    fn assertion_rows(
        &mut self,
        matching: &str,
        args: Vec<Value>,
    ) -> Result<Vec<EpistemicAssertion>> {
        let sql = format!(
            " SELECT a.*,a.agent_id AS observer_id,e.name AS subject_entity_name {ASSERTION_ROWS} WHERE {matching}"
        );
        decode(&self.rows(ASSERTION, None, &sql, args)?, &[])
    }

    fn assertions(&mut self, wanted: &AssertionFilter) -> Result<EpistemicAssertions> {
        let given = |text: &Option<String>| text.clone().filter(|text| !text.is_empty());
        let trimmed = |text: &Option<String>| {
            given(
                &text
                    .as_deref()
                    .map(|text| text.trim_matches(ecmascript_space).to_owned()),
            )
        };
        let entity_id = match (trimmed(&wanted.entity_id), trimmed(&wanted.entity)) {
            (None, Some(entity)) => match self.resolve(&entity)? {
                Some(entity) => Some(entity.id),
                None => {
                    return Ok(EpistemicAssertions {
                        items: Vec::new(),
                        count: 0,
                    });
                }
            },
            (entity_id, _) => entity_id,
        };
        let mut matching = Matching::new("a.agent_id=?", &wanted.agent_id);
        for clause in [
            filter("a.subject_entity_id", entity_id)?,
            filter("a.status", wanted.status)?,
            filter("a.predicate", wanted.predicate)?,
            filter("a.speaker", given(&wanted.speaker))?,
            filter("a.source_kind", given(&wanted.source_kind))?,
            filter("a.source_id", given(&wanted.source_id))?,
        ] {
            matching.add(clause);
        }
        if let Some(query) = given(&wanted.query) {
            matching.add((
                " AND a.normalized_content LIKE ?".into(),
                Some(format!("%{}%", lowercase_words(&query)).into()),
            ));
        }
        let count = self.rows(
            ASSERTION,
            None,
            &format!(
                " SELECT COUNT(*) AS count {ASSERTION_ROWS} WHERE {}",
                matching.sql
            ),
            matching.args.clone(),
        )?;
        let (sql, args) = matching.page(
            "a.asserted_at DESC,a.created_at DESC",
            wanted.limit,
            wanted.offset,
        );
        Ok(EpistemicAssertions {
            items: self.assertion_rows(&sql, args)?,
            count: counted(&count, "count"),
        })
    }

    fn contradictions(&mut self, wanted: &ContradictionFilter) -> Result<OntologyContradictions> {
        let mut matching = Matching::new("c.agent_id=?", &wanted.agent_id);
        for clause in [
            filter("c.status", wanted.status)?,
            filter("c.entity_id", wanted.entity_id.as_deref())?,
            filter("c.aspect_id", wanted.aspect_id.as_deref())?,
            filter("c.group_key", wanted.group_key.as_deref())?,
            filter("c.claim_key", wanted.claim_key.as_deref())?,
        ] {
            matching.add(clause);
        }
        for (clause, value) in [
            (" AND LOWER(c.entity_name)=LOWER(?)", &wanted.entity),
            (
                " AND ? IN (c.left_source_id,c.right_source_id)",
                &wanted.source_id,
            ),
        ] {
            if let Some(value) = value {
                matching.add((clause.into(), Some(value.as_str().into())));
            }
        }
        let count = self.rows(
            CONTRADICTION,
            None,
            &format!(
                " SELECT COUNT(*) AS count FROM ontology_contradictions c WHERE {}",
                matching.sql
            ),
            matching.args.clone(),
        )?;
        let (sql, args) = matching.page(
            "CASE WHEN c.status='active' THEN 0 ELSE 1 END,c.updated_at DESC",
            wanted.limit,
            wanted.offset,
        );
        let rows = self.rows(
            CONTRADICTION,
            None,
            &format!(" SELECT c.* FROM ontology_contradictions c WHERE {sql}"),
            args,
        )?;
        Ok(OntologyContradictions {
            items: decode(&rows, &[])?,
            count: counted(&count, "count"),
            limit: wanted.limit,
            offset: wanted.offset,
        })
    }

    fn stats(&mut self, views: ScopePredicate, now: &str) -> Result<KnowledgeStats> {
        const ACTIVE: &str =
            "COALESCE(e.status,'active')='active' AND COALESCE(asp.status,'active')='active'";
        let rows = self.query(
            views,
            &format!(
                ", aspect_stats AS (
                    SELECT COUNT(*) AS aspect_count,
                        COUNT(CASE WHEN asp.updated_at>=datetime(?,'-7 days') THEN 1 END) AS feedback_updated_aspect_count,
                        ROUND(COALESCE(AVG(asp.weight),0)*1000)/1000 AS average_aspect_weight,
                        COUNT(CASE WHEN asp.weight>=1.0 THEN 1 END) AS max_weight_aspect_count,
                        COUNT(CASE WHEN asp.weight<=0.1 THEN 1 END) AS min_weight_aspect_count
                    FROM entity_aspects asp JOIN entities e ON e.id=asp.entity_id AND e.agent_id=asp.agent_id WHERE {ACTIVE}
                ),
                attribute_stats AS (
                    SELECT COUNT(CASE WHEN attr.kind='attribute' THEN 1 END) AS attribute_count,
                        COUNT(CASE WHEN attr.kind='claim' THEN 1 END) AS claim_count,
                        COUNT(CASE WHEN attr.kind='constraint' THEN 1 END) AS constraint_count,
                        COUNT(DISTINCT attr.memory_id) AS assigned
                    FROM entity_attributes attr JOIN entity_aspects asp ON asp.id=attr.aspect_id AND asp.agent_id=attr.agent_id
                    JOIN entities e ON e.id=asp.entity_id AND e.agent_id=asp.agent_id WHERE attr.status='active' AND {ACTIVE}
                ),
                mentioned AS (
                    SELECT COUNT(DISTINCT mem.memory_id) AS memories FROM memory_entity_mentions mem
                    JOIN entities e ON e.id=mem.entity_id JOIN memories m ON m.id=mem.memory_id AND m.is_deleted=0
                    WHERE COALESCE(e.status,'active')='active'
                )
                SELECT aspect_stats.*,attribute_count,claim_count,constraint_count,
                    (SELECT COUNT(*) FROM entities WHERE COALESCE(status,'active')='active') AS entity_count,
                    (SELECT COUNT(*) FROM entity_dependencies dep
                        JOIN entities src ON src.id=dep.source_entity_id AND src.agent_id=dep.agent_id
                        JOIN entities dst ON dst.id=dep.target_entity_id AND dst.agent_id=dep.agent_id
                        WHERE COALESCE(dep.status,'active')='active' AND COALESCE(src.status,'active')='active' AND COALESCE(dst.status,'active')='active') AS dependency_count,
                    MAX(memories-assigned,0) AS unassigned_memory_count,
                    CASE WHEN memories>0 THEN ROUND(assigned*1.0/memories*1000)/10 ELSE 0.0 END AS coverage_percent
                FROM aspect_stats,attribute_stats,mentioned"
            ),
            vec![now.into()],
        )?;
        decode_one(&rows, &[])?.ok_or_else(|| Error::Invalid("knowledge stats unavailable".into()))
    }
}

fn entity_counts() -> String {
    let active = |kind: &str| {
        format!(
            "(SELECT COUNT(*) FROM entity_aspects asp CROSS JOIN entity_attributes attr ON attr.aspect_id=asp.id
            WHERE asp.entity_id=e.id AND asp.agent_id=e.agent_id AND COALESCE(asp.status,'active')='active'
            AND attr.agent_id=e.agent_id AND attr.kind='{kind}' AND attr.status='active') AS {kind}_count"
        )
    };
    format!(
        "(SELECT COUNT(*) FROM entity_aspects asp WHERE asp.entity_id=e.id AND asp.agent_id=e.agent_id AND COALESCE(asp.status,'active')='active') AS aspect_count,{},{}",
        active("attribute"),
        active("constraint")
    )
}
