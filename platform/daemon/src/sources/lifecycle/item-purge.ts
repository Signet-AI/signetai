import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { dbOwnerQuery, dbOwnerTransaction, ownerStatement } from "../../db/owner/runtime";
import { managedImportPaths } from "../imports/inbox";
import { purgeSourceArtifactStructureAsync } from "./artifact-graph";
import {
	deleteImportAdmissionStatements,
	sourceImportAdmissionsStatement,
	sourceItemTombstoneStatement,
} from "./purge-tx";

export interface SourceItemPurgeInput {
	readonly sourceId: string;
	readonly agentId: string;
	readonly sourcePaths: readonly string[];
	readonly at: string;
	readonly fence: () => boolean;
}

export interface SourceItemPurgeResult {
	readonly structure: number;
	readonly tombstoned: number;
}

export interface ImportOriginalPurgeResult {
	readonly originals: number;
	readonly admissions: number;
}

const ITEM_BATCH = 100;

export async function purgeSourceItems(input: SourceItemPurgeInput): Promise<SourceItemPurgeResult> {
	let structure = 0;
	let tombstoned = 0;
	for (let start = 0; start < input.sourcePaths.length; start += ITEM_BATCH) {
		const batch = input.sourcePaths.slice(start, start + ITEM_BATCH);
		for (const sourcePath of batch) {
			if (!input.fence()) return { structure, tombstoned };
			const purged = await purgeSourceArtifactStructureAsync({
				agentId: input.agentId,
				sourceId: input.sourceId,
				sourcePath,
			});
			structure += purged.entities + purged.aspects + purged.attributes + purged.dependencies;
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
			const managed = managedImportPaths(root, row.key);
			if (resolve(row.original_path) !== managed.original)
				throw new Error(`Retained import original is outside managed storage: ${row.key}`);
			await rm(managed.managed, { recursive: true, force: true });
			originals++;
			await dbOwnerTransaction(
				deleteImportAdmissionStatements({ key: row.key, agentId: row.agent_id, workspaceId: row.workspace_id }).map(
					(statement) => ownerStatement(statement.sql, [...statement.params]),
				),
				{ operation: "sources.import.admission.delete", lane: "write", deadlineMs: 10_000, estimatedWorkUnits: 2 },
			);
			admissions++;
		}
	}
}
