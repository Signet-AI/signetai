import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { Hono } from "hono";
import { LOCAL_AUTHOR } from "../../auth/audit-owner";
import { localPrincipal } from "../../auth/principal";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { DbOwnedImportAdmissionLedger } from "../../sources/imports/admission-ledger";
import { admitImport } from "../../sources/imports/inbox";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { registerImportRoutes } from "./import-routes";

const agentId = "import-outcome-agent";
let dir = "";
const saved = { path: process.env.SIGNET_PATH, agent: process.env.SIGNET_AGENT_ID };

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "signet-import-outcomes-"));
	mkdirSync(join(dir, "memory"), { recursive: true });
	process.env.SIGNET_PATH = dir;
	process.env.SIGNET_AGENT_ID = agentId;
	await closeDbAccessor();
	await initTestDbAccessor(join(dir, "memory", "memories.db"));
});

afterEach(async () => {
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
	return hono;
}

interface Entry {
	readonly fileName: string;
	readonly status: string;
	readonly outcome: string;
}

async function post(form: FormData, key?: string): Promise<Response> {
	return app().request(
		"http://localhost/api/sources/import",
		{ method: "POST", body: form, ...(key ? { headers: { "Idempotency-Key": key } } : {}) },
		{ incoming: { socket: { remoteAddress: "127.0.0.1" } } },
	);
}

function note(name: string, body: string): File {
	return new File([body], name, { type: "text/markdown" });
}

const kinds = ["folder", "empty", "oversized", "unreadable", "duplicate", "collision"] as const;

test.skipIf(process.platform === "win32")(
	"every multipart entry gets exactly one outcome at any batch position",
	async () => {
		for (const [index, kind] of kinds.entries()) {
			for (const position of [0, 1, 2]) {
				const tag = `${index}-${position}`;
				const key = `batch-${tag}`;
				const seedName = `seed-${tag}.md`;
				const seed = new FormData();
				seed.append("files", note(seedName, `seed ${tag}`));
				expect((await post(seed, key)).status).toBe(201);

				const entries: (File | string)[] = [note(`a-${tag}.md`, `alpha ${tag}`), note(`b-${tag}.md`, `beta ${tag}`)];
				const path = join(dir, `${kind}-${tag}.md`);
				if (kind === "folder") mkdirSync(path);
				if (kind === "unreadable") {
					writeFileSync(path, "locked");
					chmodSync(path, 0o000);
				}
				const bad =
					kind === "folder" || kind === "unreadable"
						? path
						: kind === "empty"
							? note(`empty-${tag}.md`, "")
							: kind === "oversized"
								? note(`big-${tag}.md`, "x".repeat(25 * 1024 * 1024 + 1))
								: note(seedName, kind === "duplicate" ? `seed ${tag}` : `changed ${tag}`);
				entries.splice(position, 0, bad);
				const form = new FormData();
				for (const entry of entries) form.append(typeof entry === "string" ? "paths" : "files", entry);

				const response = await post(form, key);
				const body: {
					readonly imported: number;
					readonly duplicates: number;
					readonly failed: number;
					readonly files: readonly Entry[];
				} = await response.json();
				const badName = typeof bad === "string" ? `${kind}-${tag}.md` : bad.name;
				const ordered = [
					...entries.filter((entry) => typeof entry !== "string"),
					...entries.filter((entry) => typeof entry === "string"),
				].map((entry) => (typeof entry === "string" ? `${kind}-${tag}.md` : entry.name));
				const badOutcome = kind === "duplicate" ? "already_imported" : "rejected";

				expect({
					kind,
					position,
					imported: body.imported,
					duplicates: body.duplicates,
					failed: body.failed,
					files: body.files.map((file) => [file.fileName, file.outcome]),
				}).toEqual({
					kind,
					position,
					imported: 2,
					duplicates: kind === "duplicate" ? 1 : 0,
					failed: kind === "duplicate" ? 0 : 1,
					files: ordered.map((name) => [name, name === badName ? badOutcome : "imported"]),
				});
				expect(response.status).toBe(kind === "duplicate" ? 201 : 207);
			}
		}
	},
	120_000,
);

test("a conflict after an imported file still reports both files", async () => {
	const first = new FormData();
	first.append("files", note("b.md", "first"));
	expect((await post(first, "k1")).status).toBe(201);
	const second = new FormData();
	second.append("files", note("a.md", "new"));
	second.append("files", note("b.md", "second"));

	const response = await post(second, "k1");

	expect(response.status).toBe(207);
	expect(await response.json()).toMatchObject({
		imported: 1,
		failed: 1,
		files: [
			{ fileName: "a.md", status: "imported" },
			{ fileName: "b.md", status: "failed" },
		],
	});
}, 20_000);

test("a failed path keeps its place among the paths", async () => {
	const paths = [join(dir, "first.md"), join(dir, "missing.md"), join(dir, "last.md")];
	writeFileSync(join(dir, "first.md"), "first");
	writeFileSync(join(dir, "last.md"), "last");
	const form = new FormData();
	for (const path of paths) form.append("paths", path);
	form.append("files", note("upload.md", "upload"));

	const response = await post(form);
	const body: { readonly files: readonly Entry[] } = await response.json();

	expect(body.files.map((file) => file.fileName)).toEqual(["upload.md", "first.md", "missing.md", "last.md"]);
}, 20_000);

test("a single conflicting file keeps its 409", async () => {
	const first = new FormData();
	first.append("files", note("note.md", "first"));
	expect((await post(first, "one")).status).toBe(201);
	const second = new FormData();
	second.append("files", note("note.md", "second"));

	const response = await post(second, "one");

	expect(response.status).toBe(409);
	expect(await response.json()).toEqual({ error: "Import admission key conflicts with different content" });
}, 20_000);
