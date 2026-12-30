import assert from "node:assert/strict";
import { migrate, open, openConnection, type Connection } from "../index.ts";
import type { CatalogDb, Catalog } from "./schema-catalog.ts";
import type { WorkloadStep } from "./reference-workload.ts";

export interface ParityConnection extends CatalogDb {
	close(): void;
}
const OPTIONS = { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" } as const;
function catalogue(db: Connection): ParityConnection {
	return {
		exec: (sql) => db.exec(sql),
		prepare: (sql) => {
			const statement = db.prepare(sql);
			return {
				all: (...args) => statement.all(...args),
				get: (...args) => statement.get(...args) ?? undefined,
				run: (...args) => statement.run(...args),
			};
		},
		close: () => db.close(),
	};
}
const inspector = open(":memory:", OPTIONS);
const addedVersions = [197, 198, 199, 200, 201, 202, 203, 204, 205] as const;
const artifacts = addedVersions.flatMap((version) => {
	const migration = inspector.call<{ readonly tables: readonly string[]; readonly indexes: readonly string[] }>(
		"schema.migration_artifacts",
		{ version },
	);
	return [...migration.tables, ...migration.indexes];
});
inspector.close();
const owned = new Set([...artifacts, "idx_recovery_embeddings_duplicate"]);
const addedVersionValues = new Set<string>(addedVersions.map(String));
const leaseColumns = [
	"lease_generation INTEGER NOT NULL DEFAULT 0",
	"lease_expires_at TEXT",
	"settled_request_id TEXT",
];
const addedColumns = new Map<string, readonly string[]>([
	["memory_jobs", leaseColumns],
	[
		"transcript_capture_jobs",
		[
			"lifecycle_token TEXT NOT NULL DEFAULT ''",
			"lease_token TEXT",
			...leaseColumns,
			"next_attempt_at TEXT",
			"failure_phase TEXT",
			"compartment_id INTEGER",
		],
	],
	[
		"board_posts",
		[
			"lease_token TEXT",
			...leaseColumns,
			"projection_attempts INTEGER NOT NULL DEFAULT 0",
			"projection_next_attempt_at TEXT",
			"projection_error TEXT",
		],
	],
	["embedding_index_state", ["projection_cursor_generation INTEGER"]],
]);
const artifactFreshness = {
	current:
		"OLD.is_deleted IS NOT NEW.is_deleted OR (OLD.ended_at IS NOT NULL AND (OLD.content IS NOT NEW.content OR NEW.ended_at IS NULL))",
	reference: "OLD.content IS NOT NEW.content OR OLD.is_deleted IS NOT NEW.is_deleted",
} as const;
const erasureFence = {
	type: "view",
	name: "agent_erasure_fence",
	tbl_name: "agent_erasure_fence",
	sql: "CREATE VIEW agent_erasure_fence AS SELECT agent_id FROM agent_purge_progress WHERE job_id <> ('legacy-archive:' || agent_id)",
} as const;
const keyedMembers =
	/FROM fts_shard_dirty r CROSS JOIN fts_shard_members m ON m\.base=r\.base AND m\.rowid=r\.rowid CROSS JOIN fts_shard_keys k ON k\.id=m\.partition_id WHERE r\.base=('\w+') AND \((.*)\) AND (k\.retired_generation IS NULL AND k\.generation<=\(SELECT active_generation FROM fts_shard_repairs WHERE base=m\.base\)) ON CONFLICT/;

function referenceDeletionTrigger(name: string, sql: string): string {
	if (name.endsWith("_evidence_purge")) {
		const guarded = /^(CREATE TRIGGER \w+ AFTER DELETE ON \w+) WHEN EXISTS\((.+?)\) (BEGIN .*)$/s.exec(sql);
		assert(guarded, `${name} must skip rows nothing cites`);
		const [, head, affected, body] = guarded;
		assert(body?.includes(`EXISTS(${affected})`), `${name} guard must match its cascade`);
		return `${head} ${body}`
			.replaceAll("WHERE +agent_id=old.agent_id", "WHERE agent_id=old.agent_id")
			.replaceAll("WHERE +derived_kind=", "WHERE derived_kind=");
	}
	if (!name.startsWith("fts_admission_")) return sql;
	assert.match(sql, keyedMembers, `${name} must look members up by row`);
	return sql
		.replace(
			keyedMembers,
			"FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base=$1 AND $3 AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base=$1 AND ($2)) ON CONFLICT",
		)
		.replaceAll("AND +agent_id=", "AND agent_id=");
}

export function referenceCatalog(actual: Catalog): Catalog {
	assert.deepEqual(
		actual.schema.find((object) => object.name === erasureFence.name),
		erasureFence,
	);
	const data =
		actual.data === undefined
			? undefined
			: Object.fromEntries(
					Object.entries(actual.data)
						.filter(([name]) => !owned.has(name))
						.map(([name, table]) => {
							const added = addedColumns.get(name);
							if (added) {
								const removed = new Set(added.map((definition) => definition.split(" ")[0]));
								const keep = (position: number) => !removed.has(table.columns[position]);
								return [
									name,
									{
										columns: table.columns.filter((_, position) => keep(position)),
										rows: table.rows.map((row) => row.filter((_, position) => keep(position))),
									},
								];
							}
							if (name !== "schema_migrations" && name !== "schema_migrations_audit") return [name, table];
							const version = table.columns.indexOf("version");
							return [
								name,
								{ ...table, rows: table.rows.filter((row) => !addedVersionValues.has(String(row[version]?.value))) },
							];
						}),
				);
	return {
		...actual,
		schema: actual.schema
			.filter(
				(object) =>
					!owned.has(object.name) &&
					!owned.has(object.tbl_name) &&
					!(object.type === "trigger" && /^(authority_version|org_job_events|agent_write_fence)_/.test(object.name)) &&
					!(object.type === "view" && (object.name === "agent_write_fence" || object.name === erasureFence.name)),
			)
			.map((object) => {
				if (object.name === "memory_artifacts_head_freshness_au")
					return {
						...object,
						sql: object.sql?.replace(artifactFreshness.current, artifactFreshness.reference) ?? null,
					};
				if (object.type === "trigger" && object.sql !== null)
					return { ...object, sql: referenceDeletionTrigger(object.name, object.sql) };
				const added = object.type === "table" ? addedColumns.get(object.name) : undefined;
				return added
					? {
							...object,
							sql: added.reduce<string | null>((sql, column) => sql?.replace(`, ${column}`, "") ?? null, object.sql),
						}
					: object;
			}),
		...(data === undefined ? {} : { data }),
	};
}
export async function loadDriver() {
	return {
		name: "Rust core binding",
		migrate: (path: string) => {
			migrate(path, OPTIONS);
		},
		openRaw: (path: string) => catalogue(openConnection(path, { ...OPTIONS, repair: true })),
		workload: (path: string, steps: readonly WorkloadStep[]) => {
			const handle = open(path, OPTIONS);
			try {
				for (const [index, step] of steps.entries()) {
					if (step.op === "exec") {
						handle.connection().exec(step.sql);
						continue;
					}
					if (step.op === "compartments.ensureShards") {
						handle.connection().core("compartments.ensure_compartment_shards", {
							c: step.compartment,
							dims: step.dimensions,
							now: OPTIONS.now,
						});
						continue;
					}
					if (step.op === "compartments.prepareVectorAdmissionWriter") {
						handle.connection().core("compartments.prepare_vector_admission_writer", {
							base: step.projection,
							store: step.store,
							initialize: true,
							now: OPTIONS.now,
						});
						continue;
					}
					if (step.op === "compartments.repairVectorAdmission") {
						handle.connection().core("compartments.prepare_vector_admission_writer", {
							base: step.projection,
							store: step.store,
							initialize: true,
							now: OPTIONS.now,
						});
						const result = handle.call<{ readonly phase: string }>("compartments.vector_admission_state", {
							projection: step.projection,
						});
						if (result.phase !== "ready") throw new Error(`Vector writer did not publish: ${result.phase}`);
						continue;
					}
					const op = {
						"compartments.prepareFtsAdmissionWriter": "compartments.prepare_fts_admission_writer",
						"compartments.repairFtsAdmission": "compartments.repair_fts_admission_step_in_tx",
					}[step.op];
					const { op: _op, ...arguments_ } = step;
					for (let batch = 0; batch < 64; batch++) {
						const requestId = `schema-workload-${index}-${batch}`;
						const result = handle.call<{ readonly phase?: string } | null>(
							op,
							{ ...arguments_, now: OPTIONS.now, requestId },
							requestId,
						);
						if (step.op !== "compartments.repairFtsAdmission" || result?.phase === "ready") break;
						if (result?.phase === "busy" || result?.phase === "unavailable" || batch === 63)
							throw new Error(`${op}: ${result?.phase}`);
					}
				}
			} finally {
				handle.close();
			}
		},
	};
}
