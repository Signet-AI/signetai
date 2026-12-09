import { columns, identifier, type CatalogDb } from "./schema-catalog.ts";

export const FIXTURE_VERSIONS = [1, 30, 60, 95, 120, 150, 176, 186, 195] as const;
export const FIXED_TIME = "2026-01-02T03:04:05.000Z";

export function insertAvailable(db: CatalogDb, table: string, row: Readonly<Record<string, unknown>>): boolean {
	const names = columns(db, table);
	if (names.length === 0) return false;
	const entries = Object.entries(row).filter(([key]) => names.includes(key));
	db.prepare(
		`INSERT INTO ${identifier(table)} (${entries.map(([key]) => identifier(key)).join(",")}) VALUES (${entries.map(() => "?").join(",")})`,
	).run(...entries.map(([, value]) => value));
	return true;
}

export function seed(db: CatalogDb): Readonly<Record<string, number>> {
	const counts: Record<string, number> = {};
	const add = (table: string, row: Readonly<Record<string, unknown>>): void => {
		if (insertAvailable(db, table, row)) counts[table] = (counts[table] ?? 0) + 1;
	};
	for (const [index, agent] of ["default", "agent_alpha", "agent_beta"].entries()) {
		if (agent !== "default")
			add("agents", {
				id: agent,
				name: agent,
				read_policy: "isolated",
				created_at: FIXED_TIME,
				updated_at: FIXED_TIME,
			});
		const id = `memory_${index}`;
		add("memories", {
			id,
			content: `Seed ${index}: café, quote ' and newline\nsecond line`,
			type: "fact",
			category: "parity",
			confidence: 0.75,
			importance: 0.25 + index / 10,
			created_at: FIXED_TIME,
			updated_at: FIXED_TIME,
			updated_by: "reference",
			agent_id: agent,
			visibility: index === 1 ? "private" : "global",
			project: `project_${index}`,
			content_hash: `hash_${index}`,
			normalized_content: `seed ${index}`,
			source_id: `source_${index}`,
			source_type: "fixture",
			scope: index === 2 ? "project" : "global",
			pinned: index === 0 ? 1 : 0,
		});
		add("conversations", {
			id: `conversation_${index}`,
			session_id: `session_${index}`,
			harness: "codex",
			started_at: FIXED_TIME,
			created_at: FIXED_TIME,
			updated_at: FIXED_TIME,
			updated_by: "reference",
		});
		add("embeddings", {
			id: `embedding_${index}`,
			content_hash: `embedding_hash_${index}`,
			vector: new Uint8Array(
				new Float32Array(Array.from({ length: 768 }, (_, dimension) => (dimension === index ? 1 : 0))).buffer,
			),
			dimensions: 768,
			source_type: "memory",
			source_id: id,
			chunk_text: `Seed ${index}`,
			created_at: FIXED_TIME,
			agent_id: agent,
		});
		add("memory_jobs", {
			id: `job_${index}`,
			memory_id: id,
			job_type: index === 2 ? "extract" : "embed",
			status: index === 1 ? "failed" : "pending",
			error: index === 1 ? "fixture_failure" : null,
			created_at: FIXED_TIME,
			updated_at: FIXED_TIME,
		});
		add("entities", {
			id: `entity_${index}`,
			name: `Fixture Entity ${index}`,
			canonical_name: `fixture entity ${index}`,
			entity_type: "concept",
			agent_id: agent,
			created_at: FIXED_TIME,
			updated_at: FIXED_TIME,
		});
		add("entity_aspects", {
			id: `aspect_${index}`,
			entity_id: `entity_${index}`,
			agent_id: agent,
			name: "Details",
			canonical_name: "details",
			created_at: FIXED_TIME,
			updated_at: FIXED_TIME,
		});
		add("entity_attributes", {
			id: `claim_${index}`,
			aspect_id: `aspect_${index}`,
			memory_id: id,
			agent_id: agent,
			kind: "fact",
			content: `Claim ${index}`,
			normalized_content: `claim ${index}`,
			confidence: 0.8,
			created_at: FIXED_TIME,
			updated_at: FIXED_TIME,
			proposal_evidence: JSON.stringify([`memory:${id}`]),
			claim_key: `claim_key_${index}`,
			group_key: "details",
		});
		add("session_transcripts", {
			session_key: `session_${index}`,
			content: `User: evidence ${index}\nAssistant: retained`,
			harness: "codex",
			project: `project_${index}`,
			agent_id: agent,
			created_at: FIXED_TIME,
		});
		add("documents", {
			id: `document_${index}`,
			source_url: `fixture:document:${index}`,
			title: `Document ${index}`,
			source_type: "text",
			content: `Document evidence ${index}`,
			content_hash: `document_hash_${index}`,
			agent_id: agent,
			created_at: FIXED_TIME,
			updated_at: FIXED_TIME,
		});
		add("memory_artifacts", {
			agent_id: agent,
			source_path: `/fixture/source_${index}/note.md`,
			source_sha256: `${index}`.repeat(64),
			source_kind: "source",
			session_id: `session_${index}`,
			session_token: `token_${index}`,
			captured_at: FIXED_TIME,
			content: `Source evidence ${index}`,
			updated_at: FIXED_TIME,
			source_id: `source_${index}`,
			source_root: `/fixture/source_${index}`,
		});
	}
	if (columns(db, "entities").length > 0) {
		add("memory_entity_mentions", { memory_id: "memory_0", entity_id: "entity_0" });
		add("relations", {
			id: "relation_0",
			source_entity_id: "entity_0",
			target_entity_id: "entity_1",
			relation_type: "related_to",
			created_at: FIXED_TIME,
		});
	}
	if (columns(db, "classifications").length > 0) {
		add("classifications", { id: "cls_reference", name: "Reference", created_at: FIXED_TIME, updated_at: FIXED_TIME });
		add("compartments", { id: 1, key: "cls_reference", created_at: FIXED_TIME });
		add("compartment_members", { compartment_id: 1, classification_id: "cls_reference" });
		db.exec("UPDATE memories SET compartment_id=1 WHERE id='memory_1'");
	}
	const vector = db.prepare("SELECT sql FROM sqlite_schema WHERE name='vec_embeddings'").get()?.sql;
	if (typeof vector !== "string" || !/USING\s+vec0/i.test(vector))
		throw new Error("sqlite-vec fixture prerequisite missing");
	if (/id\s+TEXT/i.test(vector)) {
		db.exec("INSERT INTO vec_embeddings(id,embedding) SELECT id,vector FROM embeddings ORDER BY id");
	} else {
		db.exec("INSERT INTO vec_embeddings(rowid,embedding) SELECT rowid,vector FROM embeddings ORDER BY rowid");
	}
	counts.vec_embeddings = 3;
	return counts;
}

export function legacyStart(db: CatalogDb, kind: "legacy-python" | "legacy-cli-v1"): void {
	if (kind === "legacy-python") {
		db.exec(
			"CREATE TABLE memories(id INTEGER PRIMARY KEY,content TEXT,who TEXT,why TEXT,created_at TEXT,project TEXT,session_id TEXT,importance REAL,last_accessed TEXT,access_count INTEGER,type TEXT,tags TEXT,pinned INTEGER)",
		);
		for (let index = 0; index < 3; index++)
			db.prepare("INSERT INTO memories VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
				index + 1,
				`Legacy python ${index}`,
				"writer",
				"remember",
				FIXED_TIME,
				`project_${index}`,
				`session_${index}`,
				0.75,
				FIXED_TIME,
				index,
				"fact",
				"one, two",
				index === 0 ? 1 : 0,
			);
	} else {
		db.exec(
			"CREATE TABLE memories(id TEXT PRIMARY KEY,content TEXT,type TEXT,source TEXT,importance REAL,tags TEXT,created_at TEXT,updated_at TEXT,accessed_at TEXT,access_count INTEGER)",
		);
		for (let index = 0; index < 3; index++)
			db.prepare("INSERT INTO memories VALUES(?,?,?,?,?,?,?,?,?,?)").run(
				`legacy_${index}`,
				`Legacy cli ${index}`,
				"fact",
				`source_${index}`,
				0.75,
				'["one","two"]',
				FIXED_TIME,
				FIXED_TIME,
				FIXED_TIME,
				index,
			);
	}
}
