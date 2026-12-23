import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { dbOwnerQuery } from "../../../db/owner/runtime";
import { purgeSourceItemStructure, purgeSourceItems } from "../../lifecycle/item-purge";
import { ARTIFACT_PATH_PAGE, type ArtifactPathRange, artifactPathsStatement } from "../../lifecycle/purge-tx";
import { sourceIdForObsidianRoot } from "../obsidian/graph";
import type { NativeMemorySource } from "./provider";

const LAST_CHARACTER = "\u{10ffff}";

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
				artifactPathsStatement({ ...range, agentId, harness: source.harness, after }),
				{ operation: "sources.artifact-paths", lane: "read", signal },
			);
			for (const { source_path: path } of rows)
				if (!present.has(path.replace(/\\/g, "/"))) yield { path, sourceId: range.sourceId };
			after = rows.length < ARTIFACT_PATH_PAGE ? undefined : rows.at(-1)?.source_path;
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
			if (
				present.size === 0 ||
				heirs.some((other) => isInside(other.root, source.root)) ||
				!(await isGoneOrBlank(path))
			)
				continue;
		}
		for (const vault of [source, ...others])
			if (vault !== owner && isInside(path, vault.root)) await purgeSourceItemStructure(scope(vault), path);
		await purgeSourceItems({ ...scope(owner), sourcePaths: [path] });
	}
	return kept;
}

async function isGoneOrBlank(path: string): Promise<boolean> {
	try {
		return (await lstat(path)).isFile() && (await readFile(path, "utf8")).trim() === "";
	} catch (error) {
		return error instanceof Error && Reflect.get(error, "code") === "ENOENT";
	}
}
