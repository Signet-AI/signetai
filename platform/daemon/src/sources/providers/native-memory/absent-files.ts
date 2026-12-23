import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import type { DbOwnerStatement } from "../../../db/owner/protocol";
import { dbOwnerQuery, ownerStatement } from "../../../db/owner/runtime";
import { purgeSourceItemStructure, purgeSourceItems } from "../../lifecycle/item-purge";
import { sourceIdForObsidianRoot } from "../obsidian/graph";
import type { NativeMemorySource } from "./provider";

const PATH_PAGE = 200;
const LAST_CHARACTER = "\u{10ffff}";

interface ArtifactPathRange {
	readonly kind: string;
	readonly sourceId: string | null;
	readonly after: string;
	readonly before: string;
}

interface AbsentArtifact {
	readonly path: string;
	readonly sourceId: string | null;
}

function folder(root: string): string {
	return `${resolve(root).replace(/\\/g, "/").replace(/\/$/, "")}/`;
}

export function isInside(path: string, root: string): boolean {
	const prefix = folder(root);
	return folder(path).startsWith(prefix) && folder(path) !== prefix;
}

export function artifactPathRanges(source: NativeMemorySource): readonly ArtifactPathRange[] {
	const root = folder(source.root);
	const within = { after: root, before: `${root}${LAST_CHARACTER}` };
	return source.files.flatMap(({ kind }) => [
		...(source.sourceId === undefined ? [] : [{ kind, sourceId: source.sourceId, after: "", before: LAST_CHARACTER }]),
		{ kind, sourceId: null, ...within },
		...(source.overlapping ?? []).flatMap(({ sourceId }) => (sourceId ? [{ kind, sourceId, ...within }] : [])),
	]);
}

export function artifactPathsStatement(
	source: Pick<NativeMemorySource, "harness">,
	agentId: string,
	range: ArtifactPathRange,
): DbOwnerStatement {
	return ownerStatement(
		`SELECT source_path FROM memory_artifacts
		 WHERE agent_id = ? AND harness = ? AND source_kind = ? AND source_id IS ? AND source_path > ? AND source_path < ?
		   AND is_deleted = 0
		 ORDER BY source_path LIMIT ${PATH_PAGE}`,
		[agentId, source.harness, range.kind, range.sourceId, range.after, range.before],
		"all",
	);
}

export async function* absentArtifactPaths(
	source: NativeMemorySource,
	agentId: string,
	present: ReadonlySet<string>,
	signal?: AbortSignal,
): AsyncGenerator<AbsentArtifact> {
	for (const range of artifactPathRanges(source)) {
		let after: string | undefined = range.after;
		while (after !== undefined) {
			const rows: readonly { readonly source_path: string }[] = await dbOwnerQuery(
				artifactPathsStatement(source, agentId, { ...range, after }),
				{ operation: "sources.artifact-paths", lane: "read", signal },
			);
			for (const { source_path: path } of rows)
				if (!present.has(path.replace(/\\/g, "/"))) yield { path, sourceId: range.sourceId };
			after = rows.length < PATH_PAGE ? undefined : rows.at(-1)?.source_path;
		}
	}
}

interface VaultReconciliation {
	readonly source: NativeMemorySource;
	readonly agentId: string;
	readonly present: ReadonlySet<string>;
	readonly covers: (source: NativeMemorySource, filePath: string) => boolean;
	readonly signal: AbortSignal;
}

export async function reconcileVault(input: VaultReconciliation): Promise<string | undefined> {
	const { source, agentId, present, covers, signal } = input;
	const others = source.overlapping ?? [];
	const scope = (vault: NativeMemorySource) => ({
		sourceId: vault.sourceId ?? sourceIdForObsidianRoot(vault.root),
		agentId,
		at: new Date().toISOString(),
		fence: () => !signal.aborted,
		vaultRoot: vault.root,
	});
	let kept: string | undefined;
	for await (const { path, sourceId } of absentArtifactPaths(source, agentId, present, signal)) {
		const owner = others.find((other) => other.sourceId === sourceId) ?? source;
		const heirs = others.filter((other) => covers(other, path));
		if (!covers(source, path)) {
			if (owner !== source) continue;
			if (heirs.length > 0) {
				await purgeSourceItemStructure(scope(source), path);
				continue;
			}
		} else {
			if (present.size === 0) kept = "the vault folder has no notes; nothing was removed";
			if (present.size === 0 || heirs.some((other) => isInside(other.root, source.root)) || !(await isGone(path)))
				continue;
		}
		for (const vault of [source, ...others])
			if (vault !== owner && isInside(path, vault.root)) await purgeSourceItemStructure(scope(vault), path);
		await purgeSourceItems({ ...scope(owner), sourcePaths: [path] });
	}
	return kept;
}

function isGone(path: string): Promise<boolean> {
	return lstat(path).then(
		() => false,
		(error: unknown) => error instanceof Error && Reflect.get(error, "code") === "ENOENT",
	);
}
