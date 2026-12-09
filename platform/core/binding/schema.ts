import type { Connection } from "./index.js";
export type SchemaType = "python" | "cli-v1" | "core" | "unknown";
export interface SchemaInfo {
	readonly type: SchemaType;
	readonly version: number;
	readonly hasMemories: boolean;
	readonly hasConversations: boolean;
	readonly hasEmbeddings: boolean;
	readonly hasFts: boolean;
	readonly memoryCount: number;
	readonly columns: readonly string[];
}
export interface MigrationResult {
	readonly migrated: boolean;
	readonly fromSchema: SchemaType;
	readonly toSchema: SchemaType;
	readonly memoriesMigrated: number;
	readonly errors: readonly string[];
}
export function detectSchema(connection: Connection): SchemaInfo {
	return connection.legacySchema("detect", new Date().toISOString());
}
export function ensureUnifiedSchema(connection: Connection): MigrationResult {
	return connection.legacySchema("ensure", new Date().toISOString());
}
export function initializeDatabaseSchema(connection: Connection): MigrationResult {
	return connection.legacySchema("initialize", new Date().toISOString());
}
