import type { Connection } from "./index.js";
import type { SchemaInfo, MigrationResult } from "./generated/index.ts";
export type { SchemaType, SchemaInfo, MigrationResult } from "./generated/index.ts";
export function detectSchema(connection: Connection): SchemaInfo {
	return connection.legacySchema("detect", new Date().toISOString());
}
export function ensureUnifiedSchema(connection: Connection): MigrationResult {
	return connection.legacySchema("ensure", new Date().toISOString());
}
export function initializeDatabaseSchema(connection: Connection): MigrationResult {
	return connection.legacySchema("initialize", new Date().toISOString());
}
