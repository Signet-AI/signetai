import { basename, resolve } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { dbOwnerQuery, dbOwnerSourceGraphFilePurge, dbOwnerTransaction, ownerStatement } from "../../db/owner/runtime";
import { removeContainedTranscriptPath } from "../../transcripts/import/safe-fs";
import { managedImportPaths } from "../imports/inbox";
import { purgeObsidianSourceFileEmbeddingsViaOwner } from "../providers/obsidian/embeddings";
import { purgeSourceArtifactStructureAsync } from "./artifact-graph";
import {
	deleteImportAdmissionStatements,
	sourceImportAdmissionsStatement,
	type SourceItemSelection,
	sourceItemPathsStatement,
	sourceItemTombstoneStatement,
} from "./purge-tx";

export interface SourceItemScope {
	readonly sourceId: string;
	readonly agentId: string;
	readonly at: string;
	readonly fence: () => boolean;
	readonly vaultRoot?: string;
}

export interface SourceItemPurgeInput extends SourceItemScope {
	readonly sourcePaths: readonly string[];
}

export interface SourceItemPurgeResult {
	readonly structure: number;
	readonly tombstoned: number;
}

export interface ImportOriginalPurgeResult {
	readonly originals: number;
	readonly admissions: number;
}

export async function purgeManagedImportOriginal(
	root: string,
	row: { readonly key: string; readonly agentId: string; readonly workspaceId: string; readonly originalPath: string },
): Promise<void> {
	if (!row.key || basename(row.key) !== row.key || row.key === "." || row.key === "..")
		throw new Error("Managed import identity is not a leaf name");
	const layout = resolveWorkspaceLayout(root);
	const managed = managedImportPaths(root, row.key, layout);
	if (resolve(row.originalPath) !== managed.original)
		throw new Error(`Retained import original is outside managed storage: ${row.key}`);
	const remove = async (path: string, directory: boolean) => {
		try {
			await removeContainedTranscriptPath(layout.imports, path, { directory, force: true });
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		}
	};
	await remove(managed.original, false);
	await remove(managed.managed, true);
	await deleteImportAdmission(row);
}

const ITEM_BATCH = 100;

export async function purgeSourceItems(input: SourceItemPurgeInput): Promise<SourceItemPurgeResult> {
	let structure = 0;
	let tombstoned = 0;
	for (let start = 0; start < input.sourcePaths.length; start += ITEM_BATCH) {
		const batch = input.sourcePaths.slice(start, start + ITEM_BATCH);
		for (const sourcePath of batch) {
			if (!input.fence()) return { structure, tombstoned };
			structure += await purgeSourceItemStructure(input, sourcePath);
		}
		if (!input.fence()) return { structure, tombstoned };
		await dbOwnerTransaction(
			batch.map((sourcePath) => {
				const tombstone = sourceItemTombstoneStatement({ ...input, sourcePath });
				return ownerStatement(tombstone.sql, [...tombstone.params]);
			}),
			{ operation: "sources.items.tombstone", lane: "write", deadlineMs: 30_000, estimatedWorkUnits: batch.length },
		);
		tombstoned += batch.length;
	}
	return { structure, tombstoned };
}

export async function purgeSelectedSourceItems(scope: SourceItemScope, selection: SourceItemSelection): Promise<void> {
	while (scope.fence()) {
		const rows = await dbOwnerQuery<readonly { readonly source_path: string }[]>(
			sourceItemPathsStatement(scope, selection),
			{ operation: "sources.items.select", lane: "read" },
		);
		if (rows.length === 0) return;
		await purgeSourceItems({ ...scope, sourcePaths: rows.map((row) => row.source_path) });
	}
}

async function purgeSourceItemStructure(scope: SourceItemScope, sourcePath: string): Promise<number> {
	const { sourceId, agentId, vaultRoot } = scope;
	if (vaultRoot === undefined) {
		const purged = await purgeSourceArtifactStructureAsync({ agentId, sourceId, sourcePath });
		return purged.entities + purged.aspects + purged.attributes + purged.dependencies;
	}
	const file = { agentId, sourceId, root: vaultRoot, filePath: sourcePath };
	const chunks = await purgeObsidianSourceFileEmbeddingsViaOwner(file);
	await dbOwnerSourceGraphFilePurge(file, {
		operation: "sources.graph.owner.file-purge",
		lane: "write",
		workloadClass: "maintenance",
		estimatedWorkUnits: 6,
	});
	return chunks;
}

export async function purgeImportOriginals(
	sourceId: string,
	agentId: string | undefined,
	root: string,
): Promise<ImportOriginalPurgeResult> {
	let originals = 0;
	let admissions = 0;
	for (;;) {
		const rows = await dbOwnerQuery<
			readonly {
				readonly key: string;
				readonly agent_id: string;
				readonly workspace_id: string;
				readonly original_path: string;
			}[]
		>(sourceImportAdmissionsStatement(sourceId, agentId), { operation: "sources.import.admissions", lane: "read" });
		if (rows.length === 0) return { originals, admissions };
		for (const row of rows) {
			await purgeManagedImportOriginal(root, {
				key: row.key,
				agentId: row.agent_id,
				workspaceId: row.workspace_id,
				originalPath: row.original_path,
			});
			originals++;
			admissions++;
		}
	}
}

export async function deleteImportAdmission(row: {
	readonly key: string;
	readonly agentId: string;
	readonly workspaceId: string;
}): Promise<void> {
	await dbOwnerTransaction(
		deleteImportAdmissionStatements(row).map((statement) => ownerStatement(statement.sql, [...statement.params])),
		{ operation: "sources.import.admission.delete", lane: "write", deadlineMs: 10_000, estimatedWorkUnits: 2 },
	);
}
