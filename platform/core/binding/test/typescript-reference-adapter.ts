import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createRequire } from "node:module";
import { ensureUnifiedSchema } from "../../src/migration";
import { LATEST_SCHEMA_VERSION, runMigrations } from "../../src/migrations";
import type { CatalogDb } from "./schema-catalog";
import type { WorkloadStep } from "./reference-workload";
import {
	ensureCompartmentShards,
	prepareFtsAdmissionWriter,
	prepareVectorAdmissionWriter,
	repairFtsAdmissionStepInTx,
	repairVectorAdmissionStepInTx,
} from "../../src/compartment-shards";

const require = createRequire(new URL("../../package.json", import.meta.url));
const extension: { getLoadablePath(): string } = require("sqlite-vec");

function scalar(value: unknown): string | bigint | Uint8Array | number | boolean | null {
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "bigint" ||
		typeof value === "boolean" ||
		value instanceof Uint8Array
	)
		return value;
	throw new Error("Unsupported SQLite binding");
}

function binding(value: unknown): SQLQueryBindings {
	if (typeof value === "object" && value !== null && !(value instanceof Uint8Array) && !Array.isArray(value))
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scalar(item)]));
	return scalar(value);
}

export interface ReferenceConnection extends CatalogDb {
	close(): void;
}

export function openReference(path: string): ReferenceConnection {
	const db = new Database(path);
	db.loadExtension(extension.getLoadablePath());
	db.exec(
		"PRAGMA foreign_keys=OFF; PRAGMA recursive_triggers=ON; PRAGMA busy_timeout=5000; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY",
	);
	return {
		exec: (sql) => db.exec(sql),
		prepare: (sql) => {
			const statement = db.prepare<Record<string, unknown>, SQLQueryBindings[]>(sql);
			return {
				all: (...args) => statement.all(...args.map(binding)),
				get: (...args) => statement.get(...args.map(binding)) ?? undefined,
				run: (...args) => statement.run(...args.map(binding)),
				finalize: () => statement.finalize(),
			};
		},
		close: () => db.close(),
	};
}

export function migrateReference(db: CatalogDb, targetVersion = LATEST_SCHEMA_VERSION): void {
	const legacy = db.prepare("PRAGMA table_info(memories)").all();
	if (
		legacy.some((row) => row.name === "accessed_at" || row.name === "who") &&
		!legacy.some((row) => row.name === "vector_clock")
	) {
		const result = ensureUnifiedSchema(db);
		if (result.errors.length > 0) throw new Error(result.errors.join("; "));
	}
	const stopped = new Error("reference_target_reached");
	try {
		runMigrations(db, (progress) => {
			if (progress.phase === "complete" && progress.version === targetVersion && targetVersion < LATEST_SCHEMA_VERSION)
				throw stopped;
		});
	} catch (error) {
		if (error !== stopped) throw error;
	}
}

export function migrate(
	path: string,
	options: { readonly targetVersion?: number; readonly networkFilesystem: boolean },
): void {
	const db = openReference(path);
	try {
		migrateReference(db, options.targetVersion);
	} finally {
		db.close();
	}
}
export function applyReferenceStep(db: CatalogDb, step: WorkloadStep): void {
	switch (step.op) {
		case "exec":
			db.exec(step.sql);
			return;
		case "compartments.ensureShards":
			ensureCompartmentShards(db, step.compartment, step.dimensions);
			return;
		case "compartments.prepareVectorAdmissionWriter":
			if (!prepareVectorAdmissionWriter(db, step.projection, step.store))
				throw new Error(`Writer unavailable: ${step.projection}`);
			return;
		case "compartments.prepareFtsAdmissionWriter":
			prepareFtsAdmissionWriter(db);
			return;
		case "compartments.repairFtsAdmission":
		case "compartments.repairVectorAdmission":
			for (let iteration = 0; iteration < 64; iteration++) {
				db.exec("BEGIN IMMEDIATE");
				let phase: string;
				try {
					phase =
						step.op === "compartments.repairFtsAdmission"
							? repairFtsAdmissionStepInTx(db, step.base, 100, performance.now() + 1000).phase
							: repairVectorAdmissionStepInTx(db, step.projection, step.store).phase;
					db.exec("COMMIT");
				} catch (error) {
					db.exec("ROLLBACK");
					throw error;
				}
				if (phase === "ready") return;
				if (phase === "unavailable" || phase === "busy") throw new Error(`Repair ${step.op}: ${phase}`);
			}
			throw new Error(`Repair ${step.op} exceeded 64 batches`);
	}
}
