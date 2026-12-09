export const EVERYONE_GROUP_ID = "everyone";
export const SUPERSEDE_DETACHED_PREDECESSOR_SQL =
	"CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.supersedes') END";
import type { MigrationDb } from "./migrations/contract";
export const COMPARTMENT_TABLES = [
	"memories",
	"embeddings",
	"embeddings_staging",
	"memory_hints",
	"memory_artifacts",
	"session_transcripts",
	"session_summaries",
	"session_checkpoints",
	"documents",
	"entities",
	"entity_aspects",
	"entity_attributes",
	"entity_dependencies",
	"epistemic_assertions",
	"ontology_proposals",
	"ontology_contradictions",
	"entity_communities",
	"temporal_edges",
	"daily_reflections",
	"dreaming_passes",
	"dreaming_tool_calls",
	"dreaming_history_nodes",
	"dreaming_attention",
	"memory_head_entries",
	"memory_head_revision_entries",
	"memory_search_telemetry",
	"session_recall_events",
	"cross_agent_messages",
] as const;
function exists(db: MigrationDb, table: string): boolean {
	return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) != null;
}
function citation(db: MigrationDb, agent: string, row: Record<string, unknown>): { kind: string; id: string } | null {
	const ref = typeof row.ref === "string" ? row.ref.trim() : "";
	const match = /^(memory|transcript|artifact|summary):(.+)$/.exec(ref);
	if (match?.[1] && match[2]) return { kind: match[1], id: match[2] };
	if (typeof row.memory_id === "string" && row.memory_id.trim()) return { kind: "memory", id: row.memory_id.trim() };
	const sourceId = typeof row.source_id === "string" ? row.source_id.trim() : "";
	const sourcePath = typeof row.source_path === "string" ? row.source_path.trim() : "";
	const kind = row.source_kind;

	if (sourcePath) return { kind: "artifact", id: sourcePath };
	const candidates = [sourceId, ref].flatMap((value) =>
		value
			? [
					value,
					value.replace(/^transcript:/, ""),
					value.replace(/^session:/, ""),
					`transcript:${value}`,
					`session:${value}`,
				]
			: [],
	);
	for (const value of candidates) {
		const transcript = exists(db, "session_transcripts")
			? db.prepare("SELECT session_key FROM session_transcripts WHERE agent_id=? AND session_key=?").get(agent, value)
			: undefined;
		if (typeof transcript?.session_key === "string") return { kind: "transcript", id: transcript.session_key };
		const artifact = exists(db, "memory_artifacts")
			? db
					.prepare(
						"SELECT source_path FROM _legacy_artifact_lookup WHERE agent_id=? AND ref=? ORDER BY captured_at DESC LIMIT 1",
					)
					.get(agent, value)
			: undefined;
		if (typeof artifact?.source_path === "string") return { kind: "artifact", id: artifact.source_path };
		for (const [table, key, kind] of [
			["memories", "id", "memory"],
			["session_summaries", "id", "summary"],
		]) {
			if (
				table &&
				key &&
				kind &&
				exists(db, table) &&
				db.prepare(`SELECT 1 FROM ${table} WHERE agent_id=? AND ${key}=?`).get(agent, value)
			)
				return { kind, id: value };
		}
	}
	if (typeof kind === "string" && ["memory", "transcript", "artifact", "summary"].includes(kind) && sourceId)
		return { kind, id: sourceId };
	return null;
}
export function backfillEvidenceCitations(db: MigrationDb): void {
	const artifacts = exists(db, "memory_artifacts");
	if (artifacts) {
		db.exec("CREATE TEMP TABLE _legacy_artifact_lookup(agent_id TEXT,ref TEXT,source_path TEXT,captured_at TEXT)");
		for (const column of ["source_path", "source_node_id", "session_id", "session_key", "session_token"])
			db.exec(
				`INSERT INTO _legacy_artifact_lookup SELECT agent_id,${column},source_path,captured_at FROM memory_artifacts WHERE ${column} IS NOT NULL`,
			);
		db.exec("CREATE INDEX _legacy_artifact_lookup_ref ON _legacy_artifact_lookup(agent_id,ref,captured_at DESC)");
	}
	try {
		for (const [table, kind] of [
			["entity_attributes", "attribute"],
			["entity_dependencies", "dependency"],
			["entities", "entity"],
			["entity_aspects", "aspect"],
		]) {
			if (!table || !kind || !exists(db, table)) continue;
			if (
				!db
					.prepare(`PRAGMA table_info(${table})`)
					.all()
					.some((r) => r.name === "proposal_evidence")
			)
				continue;
			db.exec(`CREATE TEMP TABLE _legacy_citation_refs AS SELECT t.id,t.agent_id,
   CASE WHEN j.type='text' THEN j.value ELSE json_extract(j.value,'$.source_ref') END ref,
   CASE WHEN j.type='object' THEN json_extract(j.value,'$.memory_id') END memory_id,
   CASE WHEN j.type='object' THEN COALESCE(json_extract(j.value,'$.source_kind'),CASE WHEN COALESCE(json_extract(j.value,'$.transcript_id'),json_extract(j.value,'$.session_key')) IS NOT NULL THEN 'transcript' END) END source_kind,
   CASE WHEN j.type='object' THEN COALESCE(json_extract(j.value,'$.source_id'),json_extract(j.value,'$.transcript_id'),json_extract(j.value,'$.session_key'),json_extract(j.value,'$.session_id'),json_extract(j.value,'$.source')) END source_id,
   CASE WHEN j.type='object' THEN json_extract(j.value,'$.source_path') END source_path
   FROM ${table} t,json_each(CASE WHEN json_valid(t.proposal_evidence) THEN CASE WHEN json_type(t.proposal_evidence)='array' THEN t.proposal_evidence ELSE '[]' END ELSE '[]' END) j WHERE j.type IN ('object','text')`);
			const page = db.prepare(
				"SELECT rowid AS cursor,* FROM _legacy_citation_refs WHERE rowid>? ORDER BY rowid LIMIT 256",
			);
			const insert = db.prepare(
				"INSERT OR IGNORE INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id) VALUES (?,?,?,?,?)",
			);
			let cursor = 0;
			try {
				for (;;) {
					const rows = page.all(cursor);
					if (rows.length === 0) break;
					for (const row of rows) {
						if (typeof row.cursor !== "number") throw new Error("Invalid evidence backfill cursor");
						cursor = row.cursor;
						if (typeof row.agent_id !== "string" || typeof row.id !== "string") continue;
						const ref = citation(db, row.agent_id, row);
						if (ref) insert.run(kind, row.id, row.agent_id, ref.kind, ref.id);
					}
				}
			} finally {
				db.exec("DROP TABLE _legacy_citation_refs");
			}
		}
		for (const [table, id, kind, source] of [
			["derived_memory_sources", "derived_memory_id", "source_kind", "source_id"],
			["aggregate_memory_sources", "aggregate_memory_id", "'memory'", "source_memory_id"],
			["aggregate_evidence_sources", "aggregate_memory_id", "source_kind", "source_id"],
		]) {
			if (table && exists(db, table))
				db.exec(
					`INSERT OR IGNORE INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id) SELECT 'memory',${id},agent_id,${kind},${source} FROM ${table} WHERE ${kind} IN ('memory','transcript','artifact','summary') AND typeof(${source})='text' AND length(${source})>0`,
				);
		}
	} finally {
		if (artifacts) db.exec("DROP TABLE _legacy_artifact_lookup");
	}
}
function installTrigger(db: MigrationDb, name: string, sql: string): void {
	const existing = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name)?.sql;
	const canonical = (value: string): string => value.trim().replace(/;$/, "");
	if (typeof existing === "string" && canonical(existing) === canonical(sql)) return;
	db.exec(`DROP TRIGGER IF EXISTS "${name.replaceAll('"', '""')}";${sql}`);
}

export function installWriteGuards(db: MigrationDb): void {
	for (const table of [
		"cross_agent_messages",
		"memories",
		"memory_artifacts",
		"session_transcripts",
		"session_summaries",
		"session_checkpoints",
		"documents",
		"memory_hints",
		"embeddings",
		"embeddings_staging",
	]) {
		if (!exists(db, table)) continue;
		const columns = new Set(
			db
				.prepare(`PRAGMA table_info(${table})`)
				.all()
				.map((row) => row.name),
		);
		const ownerColumn = table === "cross_agent_messages" ? "from_agent_id" : "agent_id";
		if (!columns.has(ownerColumn)) continue;
		const sessions = ["session_key", "session_id", "from_session_key"]
			.filter((column) => columns.has(column))
			.map((column) => `new.${column}`);
		const sources = ["source_id", "source_ref"]
			.filter((column) => columns.has(column))
			.map((column) => `new.${column}`);
		if (table === "memories" && columns.has("source_id")) sessions.push("new.source_id");
		const memory =
			table === "memories"
				? "new.id"
				: table === "memory_hints"
					? "new.memory_id"
					: table.startsWith("embeddings")
						? "CASE WHEN new.source_type='memory' THEN new.source_id END"
						: "NULL";
		const agent = table.startsWith("embeddings")
			? `COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=${memory}))`
			: `new.${ownerColumn}`;
		const lookup = (kind: string, targets: string, owner = agent) =>
			`SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=${owner} AND a.target_kind='${kind}' AND a.target_id IN (${targets})`;
		const sessionTargets = (session: string) =>
			`${session},'session:'||${session},CASE WHEN substr(${session},1,8)='session:' THEN substr(${session},9) END`;
		const sourceTargets = (source: string) =>
			`WITH RECURSIVE positions(pos) AS (SELECT instr(${source},':') UNION ALL SELECT pos+instr(substr(${source},pos+1),':') FROM positions WHERE pos>0 AND instr(substr(${source},pos+1),':')>0) SELECT ${source} UNION SELECT substr(${source},1,pos-1) FROM positions WHERE pos>0`;
		const required = [
			lookup("agent", agent),
			lookup("memory", memory),
			...sessions.map((session) => lookup("session", sessionTargets(session))),
			...sources.map((source) => lookup("source", sourceTargets(source))),
		];
		if (table === "session_checkpoints") {
			const owners =
				"SELECT agent_id FROM session_transcripts WHERE session_key=new.session_key UNION SELECT agent_id FROM session_claims WHERE session_key=new.session_key";
			for (const [kind, targets] of [
				["agent", "o.agent_id"],
				["session", sessionTargets("new.session_key")],
			] as const)
				required.push(
					`SELECT a.classification_id FROM (${owners}) o JOIN classification_assignments a ON a.agent_id=o.agent_id AND a.target_kind='${kind}' AND a.target_id IN (${targets}) WHERE new.agent_id IS NULL`,
				);
			required.push(
				"SELECT a.classification_id FROM session_transcripts t JOIN classification_assignments a ON a.agent_id=t.agent_id AND a.target_kind='source' AND a.target_id=t.source_id WHERE new.agent_id IS NULL AND t.session_key=new.session_key",
			);
		}
		if (table === "memory_hints" || table.startsWith("embeddings"))
			required.push(
				`SELECT cm.classification_id FROM memories p JOIN compartment_members cm ON cm.compartment_id=p.compartment_id WHERE p.id=${memory} AND (new.agent_id IS NULL OR p.agent_id=new.agent_id)`,
			);
		const scopeColumns = [
			"compartment_id",
			"from_agent_id",
			"from_session_key",
			"agent_id",
			"session_key",
			"session_id",
			"source_id",
			"source_ref",
			"source_type",
			"memory_id",
			"id",
		].filter((column) => columns.has(column));
		for (const event of ["INSERT", "UPDATE"]) {
			const update = event === "UPDATE" ? ` OF ${scopeColumns.join(",")}` : "";
			const changed =
				event === "UPDATE"
					? ` WHEN ${scopeColumns.map((column) => `old.${column} IS NOT new.${column}`).join(" OR ")}`
					: "";
			installTrigger(
				db,
				`${table}_compartment_${event.toLowerCase()}`,
				`CREATE TRIGGER ${table}_compartment_${event.toLowerCase()} BEFORE ${event}${update} ON ${table}${changed} BEGIN ${table === "session_checkpoints" && event === "INSERT" ? "SELECT RAISE(ABORT,'agent_required') WHERE new.agent_id IS NULL;" : ""} SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (${required.join(" UNION ")}) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END`,
			);
		}
	}
}
export function configureEvidencePurgeConnection(db: MigrationDb): void {
	db.exec("PRAGMA recursive_triggers=ON");
}

export function installEvidencePurgeLifecycle(db: MigrationDb): void {
	configureEvidencePurgeConnection(db);
	if (exists(db, "evidence_citations"))
		db.exec(
			"CREATE INDEX IF NOT EXISTS idx_dreaming_citation_purge_lookup ON evidence_citations(agent_id,derived_kind,derived_id,evidence_kind,evidence_id)",
		);
	const derived = [
		["entity", "entities", ["id"]],
		["attribute", "entity_attributes", ["id"]],
		["dependency", "entity_dependencies", ["id"]],
		["aspect", "entity_aspects", ["id"]],
		["assertion", "epistemic_assertions", ["id"]],
		["memory", "memories", ["id"]],
		["reflection", "daily_reflections", ["id"]],
		["proposal", "ontology_proposals", ["id"]],
		["contradiction", "ontology_contradictions", ["id"]],
		["community", "entity_communities", ["id"]],
		[
			"head_entry",
			"memory_head_entries",
			[db.prepare("SELECT 1 FROM pragma_table_info('memory_head_entries') WHERE name='id'").get() ? "id" : "entry_id"],
		],
		[
			"head_revision",
			"memory_head_revision_entries",
			[
				db.prepare("SELECT 1 FROM pragma_table_info('memory_head_revision_entries') WHERE name='revision_id'").get()
					? "revision_id"
					: "revision",
				"entry_id",
			],
		],
		["alias", "entity_aliases", ["id"]],
		["telemetry", "memory_search_telemetry", ["id"]],
		["telemetry", "session_recall_events", ["session_key", "context_epoch", "item_kind", "item_id"]],
	] as const;
	const keySql = (columns: readonly string[], qualifier?: string): string => {
		const terms = columns.map((column) => (qualifier ? `${qualifier}.${column}` : column));
		return terms.length === 1 ? terms.join("") : `json_array(${terms.join(",")})`;
	};
	for (const [table, kind, key] of [
		["memories", "memory", "id"],
		["session_transcripts", "transcript", "session_key"],
		["memory_artifacts", "artifact", "source_path"],
		["session_summaries", "summary", "id"],
		["entity_attributes", "attribute", "id"],
	] as const) {
		if (!exists(db, table)) continue;
		const affected = `SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='${kind}' AND evidence_id=old.${key}`;
		const deletes = derived
			.filter(([, target]) => exists(db, target))
			.map(([derivedKind, target, columns]) => {
				const targetKey = keySql(columns);
				return `DELETE FROM ${target} WHERE agent_id=old.agent_id ${target === "entities" && db.prepare("SELECT 1 FROM pragma_table_info('entities') WHERE name='person_user_id'").get() ? "AND person_user_id IS NULL" : ""} AND ${targetKey} IN (SELECT derived_id FROM (${affected}) WHERE derived_kind='${derivedKind}') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='${derivedKind}' AND c.derived_id=${keySql(columns, target)} AND NOT(c.evidence_kind='${kind}' AND c.evidence_id=old.${key}));`;
			})
			.join("");
		const enqueue = exists(db, "org_jobs")
			? `UPDATE org_jobs SET status='pending',progress_json=NULL,error=NULL,finished_at=NULL WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id AND EXISTS(${affected}); INSERT INTO org_jobs(id,kind,status,params_json,created_at) SELECT 'job_recompute_'||lower(hex(randomblob(16))),'recompute','pending',json_object('agentId',old.agent_id),datetime('now') WHERE EXISTS(${affected}) AND NOT EXISTS(SELECT 1 FROM org_jobs WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id);`
			: "";
		installTrigger(
			db,
			`${table}_evidence_purge`,
			`CREATE TRIGGER ${table}_evidence_purge AFTER DELETE ON ${table} BEGIN ${enqueue}${deletes} DELETE FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='${kind}' AND evidence_id=old.${key}; END`,
		);
	}
	for (const [kind, table, columns] of derived) {
		if (!exists(db, table)) continue;
		const oldKey = keySql(columns, "old");
		installTrigger(
			db,
			`${table}_citation_purge`,
			`CREATE TRIGGER ${table}_citation_purge AFTER DELETE ON ${table} BEGIN DELETE FROM evidence_citations WHERE derived_kind='${kind}' AND agent_id=old.agent_id AND derived_id=${oldKey}; END`,
		);
	}
}
