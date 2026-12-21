import { existsSync, readFileSync, readdirSync, statSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import components from "../../../../platform/core/binding/generated/openapi-components.json";
import { attempt } from "@signet/core";
import { MAINTENANCE_CAPS } from "@signet/core-binding";
import type {
	MaintenanceClient,
	MaintenancePrincipal,
	MaintenanceScope,
	PortableMemory,
	PortableEntity,
	PortableRelation,
	PortableBundle,
	PortableExportRow,
	PortableEmbeddingProfile,
	OfflineImportBundleResponse,
} from "@signet/core-binding";

export const portablePrincipal: MaintenancePrincipal = {
	kind: "workspaceMaintenance",
	operatorId: "signet-cli",
	local: true,
};
export interface ExportOptions {
	readonly includeEmbeddings?: boolean;
	readonly includeSkills?: boolean;
}

export interface ExportManifest {
	readonly version: string;
	readonly exportedAt: string;
	readonly audienceScoped: boolean;
	readonly embeddingProfile?: PortableEmbeddingProfile | null;
	readonly stats: {
		readonly memories: number;
		readonly entities: number;
		readonly relations: number;
		readonly skills: number;
	};
}

export interface ExportData {
	readonly manifest: ExportManifest;
	readonly agentYaml: string | null;
	readonly identityFiles: ReadonlyArray<{ name: string; content: string }>;
	readonly memories: ReadonlyArray<PortableMemory>;
	readonly entities: ReadonlyArray<PortableEntity>;
	readonly relations: ReadonlyArray<PortableRelation>;
	readonly skills: ReadonlyArray<{
		name: string;
		files: ReadonlyArray<{ path: string; content: string }>;
	}>;
}

export interface ImportOptions {
	readonly agentId?: string;
	readonly embeddingProfile?: PortableEmbeddingProfile | null;
}

export function embeddingProfileFromManifest(text: string | undefined): PortableEmbeddingProfile | undefined {
	if (text === undefined) throw new Error("Incomplete portable bundle: missing manifest.json");
	const value: unknown = JSON.parse(text);
	return (
		z
			.object({
				version: z.literal("1.0").optional(),
				exportedAt: z.iso.datetime().optional(),
				audienceScoped: z.boolean().optional(),
				stats: z
					.object({
						memories: z.number().int().nonnegative(),
						entities: z.number().int().nonnegative(),
						relations: z.number().int().nonnegative(),
						skills: z.number().int().nonnegative(),
					})
					.optional(),
				embeddingProfile: z
					.object({ model: z.string().min(1).max(4096), dimensions: z.number().int().min(1).max(65536) })
					.nullish(),
			})
			.parse(value).embeddingProfile ?? undefined
	);
}

export interface ImportInput {
	readonly manifest?: string;
	readonly skillCount?: number;
	readonly memories?: string | AsyncIterable<string>;
	readonly entities?: string | AsyncIterable<string>;
	readonly relations?: string | AsyncIterable<string>;
}

export type ExportImportResult = OfflineImportBundleResponse;

const IDENTITY_FILE_NAMES = [
	"AGENTS.md",
	"SOUL.md",
	"IDENTITY.md",
	"USER.md",
	"MEMORY.md",
	"HEARTBEAT.md",
	"TOOLS.md",
] as const;

export function isPortableIdentityFile(name: string): boolean {
	return IDENTITY_FILE_NAMES.some((allowed) => allowed === name);
}

export const MAX_EXPORT_AUTHORITY_RESTARTS = 2;

function authorityChanged(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "AUTHORITY_CHANGED";
}

export async function collectExportData(
	agentsDir: string,
	client: MaintenanceClient,
	options: ExportOptions = {},
	writePage?: (rows: readonly PortableExportRow[]) => void,
	restartOutput?: () => void,
): Promise<ExportData> {
	let agentYaml: string | null = null;
	const yamlPath = join(agentsDir, "agent.yaml");
	if (existsSync(yamlPath)) {
		agentYaml = readFileSync(yamlPath, "utf-8");
	}
	const identityFiles: Array<{ name: string; content: string }> = [];
	for (const name of IDENTITY_FILE_NAMES) {
		const path = join(agentsDir, name);
		if (existsSync(path)) {
			identityFiles.push({ name, content: readFileSync(path, "utf-8") });
		}
	}
	const memories: PortableMemory[] = [];
	const entities: PortableEntity[] = [];
	const relations: PortableRelation[] = [];
	const counts = { memory: 0, entity: 0, relation: 0 };
	const scope: MaintenanceScope = { kind: "workspaceBackup", principal: portablePrincipal };
	const exportSnapshot = async () => {
		const snapshot = await client.call("offline.exportOpen", {
			now: new Date().toISOString(),
			scope,
			budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 },
		});
		try {
			let cursor: string | undefined;
			for (;;) {
				const page = await client.call("offline.exportPage", {
					scope,
					snapshotId: snapshot.snapshotId,
					cursor,
					maxRows: MAINTENANCE_CAPS.maxExportPageRows,
					maxBytes: 1048576,
					includeEmbeddings: options.includeEmbeddings === true,
				});
				for (const row of page.rows) {
					counts[row.kind]++;
					if (writePage) continue;
					if (row.kind === "memory") memories.push(row.row);
					else if (row.kind === "entity") entities.push(row.row);
					else relations.push(row.row);
				}
				writePage?.(page.rows);
				if (page.complete) break;
				if (!page.nextCursor || page.nextCursor === cursor) throw new Error("Export snapshot made no progress");
				cursor = page.nextCursor;
			}
		} catch (error) {
			await client
				.call("offline.exportClose", { scope, snapshotId: snapshot.snapshotId })
				.catch((closeError: unknown) => {
					console.warn(
						`Export close also failed: ${closeError instanceof Error ? closeError.message : String(closeError)}; the daemon reclaims the snapshot when it expires`,
					);
					if (error instanceof Error) Reflect.set(error, "exportCloseError", closeError);
				});
			throw error;
		}
		await client.call("offline.exportClose", { scope, snapshotId: snapshot.snapshotId });
		return snapshot;
	};
	let snapshot: Awaited<ReturnType<typeof exportSnapshot>> | undefined;
	for (let restart = 0; snapshot === undefined; restart++) {
		try {
			snapshot = await exportSnapshot();
		} catch (error) {
			if (!authorityChanged(error)) throw error;
			if (restart >= MAX_EXPORT_AUTHORITY_RESTARTS || (writePage && !restartOutput))
				throw Object.assign(
					new Error("export failed: permissions changed three times; run the export again", { cause: error }),
					{ code: "AUTHORITY_CHANGED" },
				);
			console.warn(
				`export restarted: permissions changed during export (${restart + 1}/${MAX_EXPORT_AUTHORITY_RESTARTS})`,
			);
			memories.length = 0;
			entities.length = 0;
			relations.length = 0;
			counts.memory = 0;
			counts.entity = 0;
			counts.relation = 0;
			restartOutput?.();
		}
	}
	const skills: Array<{
		name: string;
		files: Array<{ path: string; content: string }>;
	}> = [];
	if (options.includeSkills !== false) {
		const skillsDir = join(agentsDir, "skills");
		if (existsSync(skillsDir)) {
			for (const entry of skillEntries(skillsDir)) {
				if (entry.isSymbolicLink())
					console.warn(`Skipping symbolic link during skill export: ${join(skillsDir, entry.name)}`);
				if (!entry.isDirectory()) continue;
				const skillFiles: Array<{ path: string; content: string }> = [];
				collectSkillFiles(join(skillsDir, entry.name), "", skillFiles);
				skills.push({ name: entry.name, files: skillFiles });
			}
		}
	}

	return {
		manifest: {
			version: "1.0",
			exportedAt: new Date().toISOString(),
			audienceScoped: snapshot.audienceScoped,
			embeddingProfile: options.includeEmbeddings ? snapshot.embeddingProfile : undefined,
			stats: {
				memories: counts.memory,
				entities: counts.entity,
				relations: counts.relation,
				skills: skills.length,
			},
		},
		agentYaml,
		identityFiles,
		memories,
		entities,
		relations,
		skills,
	};
}

function skillEntries(dir: string) {
	const entries = attempt(() => readdirSync(dir, { withFileTypes: true }));
	if (entries === undefined) console.warn(`Skipping unreadable skill directory ${dir}`);
	return entries ?? [];
}

function collectSkillFiles(dir: string, prefix: string, out: Array<{ path: string; content: string }>): void {
	for (const entry of skillEntries(dir)) {
		if (entry.isSymbolicLink()) {
			console.warn(`Skipping symbolic link during skill export: ${join(dir, entry.name)}`);
			continue;
		}
		const fullPath = join(dir, entry.name);
		const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) collectSkillFiles(fullPath, relPath, out);
		else if (entry.isFile()) {
			const content = attempt(() =>
				statSync(fullPath).size <= 1_000_000
					? new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fullPath))
					: null,
			);
			if (content === undefined) console.warn(`Skipping unreadable skill file ${fullPath}`);
			else if (content !== null) out.push({ path: relPath, content });
		}
	}
}
export function serializeExportData(data: ExportData): ReadonlyMap<string, string> {
	const files = new Map<string, string>();

	files.set("manifest.json", JSON.stringify(data.manifest, null, 2));

	if (data.agentYaml) {
		files.set("agent.yaml", data.agentYaml);
	}

	for (const f of data.identityFiles) {
		files.set(`identity/${f.name}`, f.content);
	}

	files.set("memories.jsonl", data.memories.map((m) => JSON.stringify(m)).join("\n"));

	files.set("entities.jsonl", data.entities.map((e) => JSON.stringify(e)).join("\n"));

	files.set("relations.jsonl", data.relations.map((r) => JSON.stringify(r)).join("\n"));

	for (const skill of data.skills) {
		for (const f of skill.files) {
			files.set(`skills/${skill.name}/${f.path}`, f.content);
		}
	}

	return files;
}

const bundleSchema = z.fromJSONSchema({
	$ref: "#/$defs/PortableBundle",
	$defs: JSON.parse(JSON.stringify(components.schemas).replaceAll("#/components/schemas/", "#/$defs/")),
});
const portableBundle = z.custom<PortableBundle>(
	(value) => bundleSchema.safeParse(value).success,
	"Invalid portable record or unsupported visibility",
);

async function* parseLines(
	file: string,
	input: string | AsyncIterable<string> | undefined,
): AsyncGenerator<{ readonly row: unknown; readonly line: number }> {
	async function* textLines(text: string) {
		let start = 0;
		for (;;) {
			const end = text.indexOf("\n", start);
			if (end < 0) {
				yield text.slice(start);
				break;
			}
			yield text.slice(start, end);
			start = end + 1;
		}
	}
	let line = 0;
	for await (const raw of typeof input === "string" ? textLines(input) : (input ?? [])) {
		line++;
		if (!raw.trim()) continue;
		if (Buffer.byteLength(raw) > MAINTENANCE_CAPS.maxPortableRecordBytes)
			throw new Error(`${file} line ${line} exceeds portable record byte limit`);
		let row: unknown;
		try {
			row = JSON.parse(raw);
		} catch {
			throw new Error(`${file} line ${line} is not valid JSON`);
		}
		if (typeof row !== "object" || row === null || Array.isArray(row))
			throw new Error(`${file} line ${line} is not a JSON object`);
		yield { row, line };
	}
}

export async function importBundle(
	client: MaintenanceClient,
	input: ImportInput,
	options: ImportOptions = {},
): Promise<ExportImportResult> {
	const expected =
		input.manifest === undefined
			? undefined
			: z
					.object({
						stats: z
							.object({
								memories: z.number().int().nonnegative(),
								entities: z.number().int().nonnegative(),
								relations: z.number().int().nonnegative(),
								skills: z.number().int().nonnegative(),
							})
							.optional(),
					})
					.parse(JSON.parse(input.manifest)).stats;
	if (expected !== undefined && input.skillCount !== undefined && input.skillCount !== expected.skills)
		throw new Error(`manifest.stats.skills mismatch: expected ${expected.skills}, found ${input.skillCount}`);
	const opened = await client.call("offline.importOpen", {
		now: new Date().toISOString(),
		principal: portablePrincipal,
		targetAgentId: options.agentId,
	});
	try {
		for (const kind of ["memories", "entities", "relations"] as const) {
			let records: unknown[] = [];
			let lines: number[] = [];
			let bytes = 0;
			let count = 0;
			const flush = async () => {
				if (records.length === 0) return;
				const bundle = portableBundle.parse({
					embeddingProfile: options.embeddingProfile,
					memories: [],
					entities: [],
					relations: [],
					[kind]: records,
				});
				await client
					.call("offline.importChunk", {
						requestId: randomUUID(),
						now: new Date().toISOString(),
						principal: portablePrincipal,
						importId: opened.importId,
						targetAgentId: options.agentId,
						bundle,
					})
					.catch((error: unknown) => {
						const message = error instanceof Error ? error.message : String(error);
						throw new Error(
							message.replace(
								/(memories|entities|relations)\.jsonl line (\d+)/g,
								(label: string, file: string, offset: string) =>
									lines[Number(offset) - 1] === undefined ? label : `${file}.jsonl line ${lines[Number(offset) - 1]}`,
							),
							{ cause: error },
						);
					});
				records = [];
				lines = [];
				bytes = 0;
			};
			for await (const { row, line } of parseLines(`${kind}.jsonl`, input[kind])) {
				const size = Buffer.byteLength(JSON.stringify(row));
				if (records.length >= MAINTENANCE_CAPS.maxImportChunkRows || (records.length > 0 && bytes + size > 1048576))
					await flush();
				count++;
				records.push(row);
				lines.push(line);
				bytes += size;
			}
			await flush();
			if (expected !== undefined && count !== expected[kind])
				throw new Error(`manifest.stats.${kind} mismatch: expected ${expected[kind]}, found ${count}`);
		}
		const result = await client.call("offline.importCommit", {
			requestId: randomUUID(),
			now: new Date().toISOString(),
			principal: portablePrincipal,
			importId: opened.importId,
		});
		return result;
	} catch (error) {
		try {
			await client.call("offline.importAbort", { principal: portablePrincipal, importId: opened.importId });
		} catch (cleanup) {
			throw new Error(
				`${error instanceof Error ? error.message : String(error)}; import abort failed: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`,
				{ cause: error },
			);
		}
		throw error;
	}
}

export function resolveImportPath(root: string, rel: string): string | null {
	if (rel.includes("\\") || rel.split("/").some((part) => part === ".." || part === "." || part.length === 0))
		return null;
	const base = realpathSync(root);
	const path = resolve(base, rel);
	if (!path.startsWith(`${base}${sep}`)) return null;
	let parent = path;
	while (!existsSync(parent)) {
		const next = resolve(parent, "..");
		if (next === parent) return null;
		parent = next;
	}
	const actual = realpathSync(parent);
	return actual === base || actual.startsWith(`${base}${sep}`) ? path : null;
}
