export type RepairCursorKind =
	| "relink-entities"
	| "backfill-hints"
	| "re-embed-migration"
	| "prune-generic-entities"
	| "deduplicate-semantic";

export const ALL_AGENTS_SCOPE = "*";

export interface GenericEntityCursorKey {
	readonly updatedAt: string;
	readonly id: string;
	readonly scanGeneration: number;
}

export interface SemanticDedupCursorKey {
	readonly createdAt: string;
	readonly id: string;
}

interface CursorKeys {
	readonly "deduplicate-semantic": SemanticDedupCursorKey;
	readonly "relink-entities": string;
	readonly "backfill-hints": string;
	readonly "re-embed-migration": string;
	readonly "prune-generic-entities": GenericEntityCursorKey;
}

export type RepairCursorKey<K extends RepairCursorKind> = CursorKeys[K];

export type RepairCursorDecode<K extends RepairCursorKind> =
	| { readonly ok: true; readonly key: CursorKeys[K] }
	| { readonly ok: false; readonly reason: string };

const VERSION = 1;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validKey<K extends RepairCursorKind>(kind: K, key: unknown): key is CursorKeys[K] {
	if (kind === "deduplicate-semantic")
		return (
			isRecord(key) &&
			typeof key.createdAt === "string" &&
			key.createdAt.length > 0 &&
			typeof key.id === "string" &&
			key.id.length > 0
		);
	if (kind !== "prune-generic-entities") return typeof key === "string" && key.length > 0;
	return (
		isRecord(key) &&
		typeof key.updatedAt === "string" &&
		key.updatedAt.length > 0 &&
		typeof key.id === "string" &&
		key.id.length > 0 &&
		typeof key.scanGeneration === "number" &&
		Number.isSafeInteger(key.scanGeneration) &&
		key.scanGeneration >= 0
	);
}

export function encodeRepairCursor<K extends RepairCursorKind>(kind: K, scope: string, key: CursorKeys[K]): string {
	return Buffer.from(JSON.stringify({ v: VERSION, k: kind, s: scope, p: key })).toString("base64url");
}

export function decodeRepairCursor<K extends RepairCursorKind>(
	kind: K,
	scope: string,
	cursor: string,
): RepairCursorDecode<K> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
	} catch {
		return { ok: false, reason: "is not a cursor this daemon issued" };
	}
	if (!isRecord(parsed) || parsed.v !== VERSION || typeof parsed.s !== "string")
		return { ok: false, reason: "is not a cursor this daemon issued" };
	if (parsed.k !== kind) return { ok: false, reason: `was issued for ${String(parsed.k)}, not ${kind}` };
	if (!validKey(kind, parsed.p)) return { ok: false, reason: "is not a cursor this daemon issued" };
	if (parsed.s !== scope)
		return {
			ok: false,
			reason: `was issued for ${parsed.s === ALL_AGENTS_SCOPE ? "all agents" : `agent ${parsed.s}`}, not ${
				scope === ALL_AGENTS_SCOPE ? "all agents" : `agent ${scope}`
			}`,
		};
	return { ok: true, key: parsed.p };
}
