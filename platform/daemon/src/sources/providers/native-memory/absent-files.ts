import { lstat, readFile } from "node:fs/promises";
import { dbOwnerQuery } from "../../../db/owner/runtime";
import { purgeSourceItems } from "../../lifecycle/item-purge";
import {
	ARTIFACT_PATH_PAGE,
	type ArtifactPathRange,
	artifactPathsStatement,
	otherVaultArtifactsStatement,
} from "../../lifecycle/purge-tx";
import { folderPrefix, isWithin } from "./directory";
import type { NativeMemorySource } from "./provider";

const LAST_CHARACTER = "\u{10ffff}";

export function nestedRoots(source: NativeMemorySource): readonly string[] {
	return (source.overlapping ?? []).map((other) => other.root).filter((root) => isWithin(root, source.root));
}

export function artifactPathRanges(source: NativeMemorySource): readonly ArtifactPathRange[] {
	const root = folderPrefix(source.root);
	return source.files.flatMap(({ kind }) => [
		...(source.sourceId === undefined ? [] : [{ kind, sourceId: source.sourceId, after: "", before: LAST_CHARACTER }]),
		{ kind, sourceId: null, after: root, before: `${root}${LAST_CHARACTER}` },
	]);
}

export async function* absentArtifactPaths(
	source: NativeMemorySource,
	agentId: string,
	present: ReadonlySet<string>,
	signal?: AbortSignal,
): AsyncGenerator<string> {
	const nested = nestedRoots(source);
	for (const range of artifactPathRanges(source)) {
		let after: string | undefined = range.after;
		while (after !== undefined) {
			const rows: readonly { readonly source_path: string }[] = await dbOwnerQuery(
				artifactPathsStatement({ ...range, agentId, harness: source.harness, after }),
				{ operation: "sources.artifact-paths", lane: "read", signal },
			);
			for (const { source_path: path } of rows) {
				const othersLegacyRow = range.sourceId === null && nested.some((root) => isWithin(path, root));
				if (!othersLegacyRow && !present.has(path.replace(/\\/g, "/"))) yield path;
			}
			after = rows.length < ARTIFACT_PATH_PAGE ? undefined : rows.at(-1)?.source_path;
		}
	}
}

export async function withoutFilesOfOtherVaults<File extends { readonly path: string }>(
	source: NativeMemorySource,
	agentId: string,
	files: readonly File[],
	signal: AbortSignal,
): Promise<readonly File[]> {
	if (source.harness !== "obsidian" || source.sourceId === undefined || files.length === 0) return files;
	const paths = files.map((file) => file.path.replace(/\\/g, "/"));
	const rows = await dbOwnerQuery<
		readonly { readonly path: string; readonly sourceId: string; readonly vaultRoot: string }[]
	>(otherVaultArtifactsStatement(agentId, source.sourceId, paths), {
		operation: "sources.other-vault-artifacts",
		lane: "read",
		signal,
	});
	const held = new Set<string>();
	const purge = { agentId, at: new Date().toISOString(), fence: () => !signal.aborted };
	for (const { path, sourceId, vaultRoot } of rows)
		if (source.overlapping?.some((other) => other.id === sourceId)) held.add(path);
		else await purgeSourceItems({ ...purge, sourceId, vaultRoot, sourcePaths: [path] });
	return files.filter((_, index) => !held.has(paths[index] ?? ""));
}

export async function isBlankOrGone(path: string, mayBeGone: boolean): Promise<boolean> {
	try {
		return (await lstat(path)).isFile() && (await readFile(path, "utf8")).trim() === "";
	} catch (error) {
		return mayBeGone && error instanceof Error && Reflect.get(error, "code") === "ENOENT";
	}
}
