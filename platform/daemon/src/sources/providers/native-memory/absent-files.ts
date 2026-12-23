import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import type { DbOwnerStatement } from "../../../db/owner/protocol";
import { dbOwnerQuery, ownerStatement } from "../../../db/owner/runtime";
import { purgeSourceItems } from "../../lifecycle/item-purge";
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

export function artifactPathRanges(source: NativeMemorySource): readonly ArtifactPathRange[] {
	const root = `${resolve(source.root).replace(/\\/g, "/").replace(/\/$/, "")}/`;
	return source.files.flatMap(({ kind }) => [
		...(source.sourceId === undefined ? [] : [{ kind, sourceId: source.sourceId, after: "", before: LAST_CHARACTER }]),
		{ kind, sourceId: null, after: root, before: `${root}${LAST_CHARACTER}` },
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
): AsyncGenerator<string> {
	for (const range of artifactPathRanges(source)) {
		let after: string | undefined = range.after;
		while (after !== undefined) {
			const rows: readonly { readonly source_path: string }[] = await dbOwnerQuery(
				artifactPathsStatement(source, agentId, { ...range, after }),
				{ operation: "sources.artifact-paths", lane: "read", signal },
			);
			for (const { source_path } of rows) if (!present.has(source_path.replace(/\\/g, "/"))) yield source_path;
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
	let kept: string | undefined;
	for await (const file of absentArtifactPaths(source, agentId, present, signal)) {
		if (covers(source, file)) {
			if (present.size === 0) kept = "the vault folder has no notes; nothing was removed";
			if (present.size === 0 || !(await isGone(file))) continue;
		}
		await purgeSourceItems({
			sourceId: source.sourceId ?? sourceIdForObsidianRoot(source.root),
			agentId,
			sourcePaths: [file],
			at: new Date().toISOString(),
			fence: () => !signal.aborted,
			vaultRoot: source.root,
		});
	}
	return kept;
}

function isGone(path: string): Promise<boolean> {
	return lstat(path).then(
		() => false,
		(error: unknown) => error instanceof Error && Reflect.get(error, "code") === "ENOENT",
	);
}
