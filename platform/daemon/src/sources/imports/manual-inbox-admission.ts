import { access, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { attemptAsync, type resolveWorkspaceLayout } from "@signet/core";
import type { DbOwnedImportAdmissionLedger } from "./admission-ledger";
import { admitImport, readManagedOriginal } from "./inbox";
import type { ManualInboxAdmission } from "./manual-inbox-worker";

export function createManualInboxAdmission(input: {
	readonly root: string;
	readonly layout: ReturnType<typeof resolveWorkspaceLayout>;
	readonly ledger: DbOwnedImportAdmissionLedger;
}): ManualInboxAdmission {
	const { layout, ledger } = input;
	const enabledMarker = join(layout.imports, ".manual-inbox-enabled");
	return {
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
			const row = await ledger.find(key);
			if (row && row.status !== "pending" && row.status !== "processing" && row.status !== "failed") return row;
			if (row?.status === "processing" && row.sourceId) return ledger.transition(key, "processing", "imported");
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
