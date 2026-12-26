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
const addedVersions = [197, 198, 199, 200, 201, 202, 203] as const;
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
const addedColumns = new Map([
	["transcript_capture_jobs", { column: "lifecycle_token", sql: ", lifecycle_token TEXT NOT NULL DEFAULT ''" }],
	["embedding_index_state", { column: "projection_cursor_generation", sql: ", projection_cursor_generation INTEGER" }],
]);
const artifactFreshness = {
	current:
		"OLD.is_deleted IS NOT NEW.is_deleted OR (OLD.ended_at IS NOT NULL AND (OLD.content IS NOT NEW.content OR NEW.ended_at IS NULL))",
	reference: "OLD.content IS NOT NEW.content OR OLD.is_deleted IS NOT NEW.is_deleted",
} as const;
const admissionJobs = {
	kinds: { current: "kind IN ('classify','unclassify','classify-cancelling')", reference: "kind IN ('classify')" },
	predicate: (job: string) => {
		const previous = `json_extract(CASE WHEN json_valid(${job}.params_json) THEN ${job}.params_json ELSE '{}' END,'$.previousAssignment')`;
		const reference = `${job}.kind='classify' AND ${job}.status IN ('pending','running','failed')`;
		return {
			current: `((${reference}) OR (((${job}.kind='unclassify' AND ${previous}=1) OR (${job}.kind='classify-cancelling' AND ${job}.started_at IS NOT NULL)) AND ${job}.status IN ('running','failed')))`,
			reference,
		};
	},
} as const;
function referenceAdmission(sql: string): string {
	return ["_signet_classification_job", "__signet_classification_job"].reduce(
		(text, job) => {
			const { current, reference } = admissionJobs.predicate(job);
			return text.replaceAll(current, reference);
		},
		sql.replaceAll(admissionJobs.kinds.current, admissionJobs.kinds.reference),
	);
}
export function referenceCatalog(actual: Catalog): Catalog {
	const data =
		actual.data === undefined
			? undefined
			: Object.fromEntries(
					Object.entries(actual.data)
						.filter(([name]) => !owned.has(name))
						.map(([name, table]) => {
							const added = addedColumns.get(name);
							if (added) {
								const index = table.columns.indexOf(added.column);
								return [
									name,
									{
										columns: table.columns.filter((_, position) => position !== index),
										rows: table.rows.map((row) => row.filter((_, position) => position !== index)),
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
					!(object.type === "trigger" && object.name.startsWith("authority_version_")),
			)
			.map((object) => {
				if (object.name === "memory_artifacts_head_freshness_au")
					return {
						...object,
						sql: object.sql?.replace(artifactFreshness.current, artifactFreshness.reference) ?? null,
					};
				if (object.type === "trigger" && object.name.startsWith("fts_admission_"))
					return { ...object, sql: object.sql === null ? null : referenceAdmission(object.sql) };
				const added = object.type === "table" ? addedColumns.get(object.name) : undefined;
				return added ? { ...object, sql: object.sql?.replace(added.sql, "") ?? null } : object;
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
