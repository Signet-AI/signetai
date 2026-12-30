import { access, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { attemptAsync, loadSourceRemovals, loadSourcesConfig, type resolveWorkspaceLayout } from "@signet/core";
import { sourceRunAgent } from "../lifecycle/source-index";
import { leaseSourceMutation } from "../lifecycle/source-removal";
import type { DbOwnedImportAdmissionLedger } from "./admission-ledger";
import { deleteImportAdmission } from "../lifecycle/item-purge";
import { admitImport, readManagedOriginal } from "./inbox";
import type { ManualInboxAdmission, SourceHold } from "./manual-inbox-worker";

export function createManualInboxAdmission(input: {
	readonly root: string;
	readonly layout: ReturnType<typeof resolveWorkspaceLayout>;
	readonly ledger: DbOwnedImportAdmissionLedger;
}): ManualInboxAdmission {
	const { layout, ledger } = input;
	const enabledMarker = join(layout.imports, ".manual-inbox-enabled");
	const holdSource = (sourceId: string): SourceHold => {
		const removing = loadSourceRemovals(input.root).some((removal) => removal.source.id === sourceId);
		const release = leaseSourceMutation(sourceId, input.root);
		if (typeof release !== "function") return release;
		let kept = false;
		try {
			const source = loadSourcesConfig(input.root).sources.find((entry) => entry.id === sourceId);
			if (source) {
				if (sourceRunAgent(source) !== ledger.scope.agentId)
					return { error: "the source that keeps this file belongs to another agent" };
				kept = true;
				return release;
			}
			return removing ? { error: "the source that keeps this file is still being removed" } : "missing";
		} finally {
			if (!kept) release();
		}
	};
	return {
		holdSource,
		isEnabled: async () =>
			(await attemptAsync(async () => {
				await access(enabledMarker);
				return true;
			})) ?? false,
		enable: async () => {
			await mkdir(layout.imports, { recursive: true });
			const tmp = `${enabledMarker}.tmp-${process.pid}`;
			await writeFile(tmp, "enabled\n", { mode: 0o600 });
			await rename(tmp, enabledMarker);
		},
		claim: async ({ key, fileName, bytes }) => {
			let row = await ledger.find(key);
			if (row?.status === "processing" && row.sourceId) row = await ledger.transition(key, "processing", "imported");
			if ((row?.status === "imported" || row?.status === "duplicate") && row.sourceId) {
				const hold = holdSource(row.sourceId);
				if (hold === "missing") {
					await deleteImportAdmission({
						key,
						agentId: ledger.scope.agentId,
						workspaceId: ledger.scope.workspaceId ?? "",
					});
					row = undefined;
				} else if (typeof hold === "function") hold();
			}
			if (row && row.status !== "pending" && row.status !== "processing" && row.status !== "failed") return row;
			const admitted =
				row ?? (await admitImport({ root: input.root, layout, fileName, bytes, idempotencyKey: key, ledger }));
			const retained = await readManagedOriginal(admitted.originalPath);
			await ledger.lease(key);
			return { key, fileName, originalPath: admitted.originalPath, bytes: retained, status: "processing" };
		},
		record: async (row) => {
			await ledger.transition(row.key, "processing", row.status, row.error, { sourceId: row.sourceId });
		},
		reject: async ({ fileName, path, signature, size, error }) => {
			const key = `quarantine:${fileName}:${signature}`;
			await ledger.upsert({ key, fileName, status: "quarantined", originalPath: path, sha256: "", size });
			await ledger.transition(key, "quarantined", "quarantined", error);
		},
		recordPublication: async (row) => {
			await ledger.recordPublication(row);
		},
		reconcile: async () => {
			await ledger.recoverExpiredLeases();
		},
	};
}
