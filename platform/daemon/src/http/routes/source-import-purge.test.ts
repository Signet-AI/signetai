import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { Hono } from "hono";
import { LOCAL_AUTHOR } from "../../auth/audit-owner";
import { localPrincipal } from "../../auth/principal";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { DbOwnedImportAdmissionLedger } from "../../sources/imports/admission-ledger";
import { admitImport } from "../../sources/imports/inbox";
import { clearSourceIndexProgressForTests } from "../../sources/lifecycle/index-progress";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { registerImportRoutes } from "./import-routes";
import { registerSourcesRoutes } from "./sources-routes";

const agentId = "import-purge-agent";
let dir = "";
const saved = { path: process.env.SIGNET_PATH, agent: process.env.SIGNET_AGENT_ID };

beforeEach(async () => {
	clearSourceIndexProgressForTests();
	dir = mkdtempSync(join(tmpdir(), "signet-import-purge-"));
	mkdirSync(join(dir, "memory"), { recursive: true });
	process.env.SIGNET_PATH = dir;
	process.env.SIGNET_AGENT_ID = agentId;
	await closeDbAccessor();
	await initTestDbAccessor(join(dir, "memory", "memories.db"));
});

afterEach(async () => {
	clearSourceIndexProgressForTests();
	await closeDbAccessor();
	for (const [key, value] of [
		["SIGNET_PATH", saved.path],
		["SIGNET_AGENT_ID", saved.agent],
	] as const) {
		if (value === undefined) Reflect.deleteProperty(process.env, key);
		else process.env[key] = value;
	}
	rmSync(dir, { recursive: true, force: true });
});

function app(): Hono {
	const hono = new Hono();
	hono.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		c.set("author", LOCAL_AUTHOR);
		await next();
	});
	const ledger = () => new DbOwnedImportAdmissionLedger(getDbAccessor(), { agentId });
	registerImportRoutes(hono, {
		durableImportAdmission: {
			admit: async ({ fileName, bytes, idempotencyKey }) => {
				const layout = resolveWorkspaceLayout(dir);
				return admitImport({ root: layout.root, layout, fileName, bytes, idempotencyKey, ledger: ledger() });
			},
			begin: async (key) => {
				await ledger().lease(key);
			},
			complete: async ({ key, status, sourceId, error }) => {
				await ledger().transition(key, "processing", status, error, { sourceId });
			},
		},
	});
	registerSourcesRoutes(hono, { agentsDir: dir });
	return hono;
}

async function importFile(duplicateMode = "skip"): Promise<{ readonly sourceId: string; readonly status: string }> {
	const form = new FormData();
	form.append("files", new File(["name,email\nAda,ada@example.com\n"], "contacts.csv", { type: "text/csv" }));
	form.set("duplicateMode", duplicateMode);
	const response = await app().request("/api/sources/import", { method: "POST", body: form });
	expect(response.status).toBe(201);
	const body: { readonly files: readonly { readonly sourceId: string; readonly status: string }[] } =
		await response.json();
	const file = body.files[0];
	if (!file) throw new Error("import returned no file");
	return file;
}

function ledgerRows(sourceId: string): readonly { readonly original_path: string }[] {
	return getDbAccessor().withReadDb((db) =>
		db.prepare("SELECT original_path FROM import_admission_ledger WHERE source_id = ?").all(sourceId),
	);
}

test("removing an imported file removes its retained original and admission record (#2231)", async () => {
	const first = await importFile();
	const [row] = ledgerRows(first.sourceId);
	if (!row) throw new Error("import left no admission record");
	expect(existsSync(row.original_path)).toBe(true);

	const removed = await app().request(`/api/sources/${encodeURIComponent(first.sourceId)}`, { method: "DELETE" });
	expect(removed.status).toBe(200);
	expect(await removed.json()).toMatchObject({ removal: "removed" });
	expect(existsSync(row.original_path)).toBe(false);
	expect(ledgerRows(first.sourceId)).toEqual([]);

	const again = await importFile();
	expect(again.status).toBe("imported");
	expect(again.sourceId).not.toBe(first.sourceId);
});

test("re-uploading the same file honors reimport and replace through the durable ledger (#2232)", async () => {
	const first = await importFile();
	const reimported = await importFile("reimport");
	expect(reimported.status).toBe("imported");
	expect(reimported.sourceId).not.toBe(first.sourceId);
	const replaced = await importFile("replace");
	expect(replaced.status).toBe("imported");
	const listed: { readonly sources: readonly { readonly kind: string }[] } = await (
		await app().request("/api/sources")
	).json();
	expect(listed.sources.filter((source) => source.kind === "import")).toHaveLength(2);
});
