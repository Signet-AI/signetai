import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addImportedSource, loadSourcesConfig } from "@signet/core";
import { Hono } from "hono";
import { localPrincipal } from "../../auth/principal";
import { LOCAL_AUTHOR } from "../../auth/audit-owner";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { IMPORT_MAX_BATCH_BYTES } from "../../sources/imports/normalizer";
import { purgeSourceArtifactStructureInTx } from "../../sources/lifecycle/artifact-graph";
import { registerImportRoutes } from "./import-routes";
import { ImportAdmissionConflictError, type DurableImportAdmission } from "../../sources/imports/inbox";

function attemptRealpath(path: string): boolean {
	try {
		realpathSync(path);
		return true;
	} catch {
		return false;
	}
}

function formWithFile(file: File, duplicateMode = "skip"): FormData {
	const form = new FormData();
	form.append("files", file);
	form.set("duplicateMode", duplicateMode);
	return form;
}

describe("import routes", () => {
	let dir = "";
	let previousPath: string | undefined;
	let previousAgentId: string | undefined;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-import-routes-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		previousPath = process.env.SIGNET_PATH;
		previousAgentId = process.env.SIGNET_AGENT_ID;
		process.env.SIGNET_PATH = dir;
		process.env.SIGNET_AGENT_ID = "import-test-agent";
		await closeDbAccessor();
		await initTestDbAccessor(join(dir, "memory", "memories.db"));
	});

	afterEach(async () => {
		await closeDbAccessor();
		if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		else process.env.SIGNET_PATH = previousPath;
		if (previousAgentId === undefined) Reflect.deleteProperty(process.env, "SIGNET_AGENT_ID");
		else process.env.SIGNET_AGENT_ID = previousAgentId;
		rmSync(dir, { recursive: true, force: true });
	});

	function app(): Hono {
		const instance = admittedLocalApp();
		registerImportRoutes(instance, {
			durableImportAdmission: {
				admit: async ({ fileName, bytes }) => ({
					key: `test:${fileName}:${bytes.byteLength}`,
					originalPath: join(dir, "retained", fileName),
					sha256: "test",
					size: bytes.byteLength,
				}),
				begin: async () => {},
				complete: async () => {},
			},
		});
		return instance;
	}

	it("local re-import preserves the pre-registry source ID golden", async () => {
		const sourceId = "import:e56c76bed6269b89:419e2ff8";
		const legacy = addImportedSource(
			{
				fileName: "golden.md",
				format: "markdown",
				agentId: "import-test-agent",
				contentHash: "e56c76bed6269b89a21624022927aa12373087b27da6bbc54d950e15a3be68e6",
				sourceId,
			},
			dir,
		);
		expect(legacy.ok).toBe(true);
		for (let attempt = 0; attempt < 2; attempt++) {
			const response = await app().request("/api/sources/import", {
				method: "POST",
				body: formWithFile(new File(["legacy local golden document"], "golden.md", { type: "text/markdown" })),
			});
			expect(response.status).toBe(201);
			expect((await response.json()).files[0].sourceId).toBe(sourceId);
		}
		expect(loadSourcesConfig(dir).sources.map((source) => source.id)).toEqual([sourceId]);
		expect(loadSourcesConfig(dir).sources[0]?.providerSettings?.contentRegistry).toBe(true);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT source_id FROM import_content_registry WHERE agent_id='import-test-agent'").all(),
			),
		).toEqual([{ source_id: sourceId }]);
	});

	it("admits multipart bytes before document normalization", async () => {
		const seen: Uint8Array[] = [];
		const admission: DurableImportAdmission = {
			admit: async ({ bytes, fileName }) => {
				seen.push(bytes);
				return { key: `k:${fileName}`, originalPath: `/durable/${fileName}`, sha256: "hash", size: bytes.byteLength };
			},
			begin: async () => {},
			complete: async () => {},
		};
		const instance = admittedLocalApp();
		registerImportRoutes(instance, { durableImportAdmission: admission });
		const response = await instance.request("/api/sources/import", {
			method: "POST",
			body: formWithFile(new File(["hello"], "note.txt", { type: "text/plain" })),
		});
		expect(response.status).toBe(201);
		expect(new TextDecoder().decode(seen[0])).toBe("hello");
	});

	it("threads a bounded idempotency key with a deterministic per-file suffix", async () => {
		const seen: string[] = [];
		const admission: DurableImportAdmission = {
			admit: async ({ fileName, idempotencyKey }) => {
				seen.push(`${fileName}:${idempotencyKey}`);
				return { key: `k:${fileName}`, originalPath: `/durable/${fileName}`, sha256: "hash", size: 1 };
			},
			begin: async () => {},
			complete: async () => {},
		};
		const instance = admittedLocalApp();
		registerImportRoutes(instance, { durableImportAdmission: admission });
		const form = new FormData();
		form.append("files", new File(["a"], "a.txt"));
		form.append("files", new File(["b"], "b.txt"));
		const response = await instance.request("/api/sources/import", {
			method: "POST",
			headers: { "Idempotency-Key": "batch-key" },
			body: form,
		});
		expect(response.status).toBe(201);
		expect(seen).toEqual(["a.txt:batch-key:a.txt", "b.txt:batch-key:b.txt"]);
	});

	it("routes JSONL uploads to the transcript importer instead of generic import", async () => {
		const response = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(
				new File(['{"session_id":"s","messages":[]}\\n'], "conversation.jsonl", { type: "application/x-ndjson" }),
			),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			error: "Transcript JSONL must be uploaded through /api/sources/imports",
		});
	});

	it("imports a JSON file and records durable source metadata", async () => {
		const response = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(
				new File(['{"messages":[{"role":"user","content":"hello"}]}'], "export.json", { type: "application/json" }),
			),
		});

		expect(response.status).toBe(201);
		const body = (await response.json()) as {
			imported: number;
			failed: number;
			files: Array<{
				status: string;
				sourceId?: string;
				extraction?: { documentEntityId: string | null };
			}>;
		};
		expect(body.imported).toBe(1);
		expect(body.failed).toBe(0);
		expect(body.files[0]?.status).toBe("imported");
		expect(body.files[0]?.extraction).toEqual({ documentEntityId: expect.any(String) });
		expect(loadSourcesConfig(dir).sources[0]?.kind).toBe("import");
		expect(loadSourcesConfig(dir).sources[0]?.providerSettings?.format).toBe("json");
		const artifacts = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT source_kind, source_path, source_meta_json FROM memory_artifacts ORDER BY source_path")
					.all() as Array<{ source_kind: string; source_path: string; source_meta_json: string }>,
		);
		expect(artifacts.map((row) => row.source_kind).sort()).toEqual(
			["source_import_json_canonical", "source_import_json_projection"].sort(),
		);
		const canonical = artifacts.find((row) => row.source_kind === "source_import_json_canonical");
		expect(JSON.parse(canonical?.source_meta_json ?? "{}")).toMatchObject({
			representation: "structured-json-canonical",
		});
		const projection = artifacts.find((row) => row.source_kind === "source_import_json_projection");
		expect(JSON.parse(projection?.source_meta_json ?? "{}")).toMatchObject({
			importExtraction: body.files[0]?.extraction,
		});
		const attention = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT subject_ref, kind FROM dreaming_attention").all() as Array<{
					subject_ref: string;
					kind: string;
				}>,
		);
		expect(attention).toContainEqual({ subject_ref: `source:${body.files[0]?.sourceId}`, kind: "hygiene" });
	});

	it("imports a selected local filesystem path and rejects remote path acquisition", async () => {
		const path = join(dir, "selected.json");
		writeFileSync(path, '{"selected":true}');
		const localForm = new FormData();
		localForm.append("paths", path);
		const localResponse = await app().request(
			"http://localhost/api/sources/import",
			{
				method: "POST",
				body: localForm,
			},
			{ incoming: { socket: { remoteAddress: "127.0.0.1" } } },
		);
		expect(localResponse.status).toBe(201);
		expect((await localResponse.json()).imported).toBe(1);

		const remoteForm = new FormData();
		remoteForm.append("paths", path);
		const remoteResponse = await app().request("https://remote.example/api/sources/import", {
			method: "POST",
			body: remoteForm,
		});
		expect(remoteResponse.status).toBe(400);
		expect(await remoteResponse.json()).toEqual({
			error: "Filesystem path imports are only available on a local daemon",
		});
	});

	it("records a path that cannot be resolved as that file's failure and keeps importing", async () => {
		const good = join(dir, "good.json");
		writeFileSync(good, '{"good":true}');
		const loop = join(dir, "looped.json");
		symlinkSync(loop, loop);
		const form = new FormData();
		for (const path of [join(dir, "bad\0path.json"), loop, good]) form.append("paths", path);
		const response = await app().request(
			"http://localhost/api/sources/import",
			{ method: "POST", body: form },
			{ incoming: { socket: { remoteAddress: "127.0.0.1" } } },
		);
		expect(response.status).toBe(207);
		const body = await response.json();
		expect(body.imported).toBe(1);
		expect(body.failed).toBe(2);
	});

	it("records a path under an unreadable parent as that file's failure and keeps importing", async () => {
		const locked = join(dir, "locked");
		mkdirSync(locked);
		writeFileSync(join(locked, "inside.json"), '{"inside":true}');
		const good = join(dir, "good.json");
		writeFileSync(good, '{"good":true}');
		chmodSync(locked, 0o000);
		try {
			if (attemptRealpath(join(locked, "inside.json"))) return;
			const form = new FormData();
			for (const path of [join(locked, "inside.json"), good]) form.append("paths", path);
			const response = await app().request(
				"http://localhost/api/sources/import",
				{ method: "POST", body: form },
				{ incoming: { socket: { remoteAddress: "127.0.0.1" } } },
			);
			expect(response.status).toBe(207);
			const body = await response.json();
			expect(body.imported).toBe(1);
			expect(body.failed).toBe(1);
		} finally {
			chmodSync(locked, 0o700);
		}
	});

	it("reports duplicates without creating a second source", async () => {
		const file = new File(["name,email\nAda,ada@example.com\n"], "contacts.csv", { type: "text/csv" });
		const first = await app().request("/api/sources/import", { method: "POST", body: formWithFile(file) });
		const second = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(new File(["name,email\nAda,ada@example.com\n"], "contacts.csv", { type: "text/csv" })),
		});

		expect(first.status).toBe(201);
		const chunks = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT source_kind, source_meta_json FROM memory_artifacts WHERE source_kind = ?")
					.all("source_import_csv_chunk") as Array<{ source_kind: string; source_meta_json: string }>,
		);
		expect(chunks).toHaveLength(1);
		expect(JSON.parse(chunks[0]?.source_meta_json ?? "{}")).toMatchObject({
			representation: "table-row-range",
			rowStart: 1,
			rowEnd: 1,
		});
		expect(second.status).toBe(201);
		const body = (await second.json()) as {
			imported: number;
			failed: number;
			files: Array<{ fileName: string; status: string; sourceId: string }>;
		};
		expect(body).toMatchObject({
			imported: 0,
			failed: 0,
			files: [
				{
					fileName: "contacts.csv",
					status: "duplicate",
					sourceId: expect.any(String),
					extraction: { documentEntityId: expect.any(String) },
				},
			],
		});
		expect(loadSourcesConfig(dir).sources).toHaveLength(1);
	});

	it("reserves a reimport source identity before source writes", async () => {
		const content = "name,email\nAda,ada@example.com\n";
		const first = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(new File([content], "contacts.csv", { type: "text/csv" })),
		});
		expect(first.status).toBe(201);
		const reimported = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(new File([content], "contacts.csv", { type: "text/csv" }), "reimport"),
		});
		expect(reimported.status).toBe(201);
		const body = (await reimported.json()) as {
			files: Array<{ status: string; sourceId: string; duplicate: boolean }>;
		};
		expect(body.files[0]).toMatchObject({ status: "imported", duplicate: true, sourceId: expect.any(String) });
		expect(loadSourcesConfig(dir).sources).toHaveLength(2);
	});

	it("retries a default-skip duplicate after a crash leaves its artifact without a completion marker across restart", async () => {
		const content = "name,email\nAda,ada@example.com\n";
		const fileName = "contacts.csv";
		const first = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(new File([content], fileName, { type: "text/csv" })),
		});
		const firstBody = (await first.json()) as { files: Array<{ sourceId: string }> };
		const sourceId = firstBody.files[0]?.sourceId;
		const sourcePath = `imports/${sourceId}/${fileName}`;
		expect(first.status).toBe(201);
		expect(sourceId).toEqual(expect.any(String));

		getDbAccessor().withWriteTx((db) => {
			purgeSourceArtifactStructureInTx(db, {
				agentId: "import-test-agent",
				sourceId: sourceId ?? "",
				sourcePath,
			});
			const artifact = db
				.prepare(
					"SELECT source_meta_json FROM memory_artifacts WHERE agent_id = ? AND source_id = ? AND source_path = ?",
				)
				.get("import-test-agent", sourceId, sourcePath) as { source_meta_json: string | null };
			const { importExtraction: _, ...sourceMeta } = JSON.parse(artifact.source_meta_json ?? "{}") as Record<
				string,
				unknown
			>;
			db.prepare(
				"UPDATE memory_artifacts SET source_meta_json = ? WHERE agent_id = ? AND source_id = ? AND source_path = ?",
			).run(JSON.stringify(sourceMeta), "import-test-agent", sourceId, sourcePath);
		});
		const config = loadSourcesConfig(dir);
		writeFileSync(
			join(dir, "sources.json"),
			`${JSON.stringify({
				...config,
				sources: config.sources.map((source) => {
					const { lastIndexedAt: _, ...incomplete } = source;
					return incomplete;
				}),
			})}\n`,
		);
		await closeDbAccessor();
		await initTestDbAccessor(join(dir, "memory", "memories.db"));

		const retry = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(new File([content], fileName, { type: "text/csv" })),
		});

		expect(retry.status).toBe(201);
		expect(await retry.json()).toMatchObject({
			imported: 1,
			failed: 0,
			files: [{ fileName, status: "imported", sourceId, duplicate: true }],
		});
		expect(loadSourcesConfig(dir).sources).toEqual([
			expect.objectContaining({ id: sourceId, lastIndexedAt: expect.any(String) }),
		]);
		expect(
			getDbAccessor().withReadDb(
				(db) =>
					(
						db
							.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE agent_id = ? AND source_id = ?")
							.get("import-test-agent", sourceId) as { count: number }
					).count,
			),
		).toBe(2);
	});

	it("indexes an existing duplicate for a different agent scope", async () => {
		const content = "name,email\nAda,ada@example.com\n";
		const first = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(new File([content], "contacts.csv", { type: "text/csv" })),
		});
		process.env.SIGNET_AGENT_ID = "second-import-test-agent";
		const second = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(new File([content], "contacts.csv", { type: "text/csv" })),
		});

		expect(first.status).toBe(201);
		expect(second.status).toBe(201);
		expect(await second.json()).toMatchObject({
			imported: 1,
			failed: 0,
			files: [{ fileName: "contacts.csv", status: "imported", duplicate: false }],
		});
		expect(loadSourcesConfig(dir).sources).toHaveLength(2);
	});

	it("does not replace another agent's imported source", async () => {
		const content = "name,email\nAda,ada@example.com\n";
		const first = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(new File([content], "old-name.csv", { type: "text/csv" })),
		});
		const firstBody = (await first.json()) as { files: Array<{ sourceId: string }> };
		process.env.SIGNET_AGENT_ID = "second-import-test-agent";
		const second = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(new File([content], "new-name.csv", { type: "text/csv" }), "replace"),
		});
		const secondBody = (await second.json()) as {
			imported: number;
			failed: number;
			files: Array<{ status: string; duplicate: boolean; sourceId: string }>;
		};

		expect(first.status).toBe(201);
		expect(second.status).toBe(201);
		expect(secondBody).toMatchObject({
			imported: 1,
			failed: 0,
			files: [{ status: "imported", duplicate: false }],
		});
		expect(secondBody.files[0]?.sourceId).not.toBe(firstBody.files[0]?.sourceId);
		expect(loadSourcesConfig(dir).sources).toHaveLength(2);
		expect(
			getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE agent_id = ? AND source_id = ?")
						.get("import-test-agent", firstBody.files[0]?.sourceId) as { count: number },
			).count,
		).toBeGreaterThan(0);
	});

	it("stages replacement before removing the old source", async () => {
		const content = "name,email\nAda,ada@example.com\n";
		const first = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(new File([content], "old-name.csv", { type: "text/csv" })),
		});
		const second = await app().request("/api/sources/import", {
			method: "POST",
			body: formWithFile(new File([content], "new-name.csv", { type: "text/csv" }), "replace"),
		});

		expect(first.status).toBe(201);
		const firstBody = (await first.json()) as { files: Array<{ sourceId: string }> };
		expect(second.status).toBe(201);
		expect(await second.json()).toMatchObject({
			imported: 1,
			failed: 0,
			files: [{ fileName: "new-name.csv", status: "imported", duplicate: true }],
		});
		const lifecycle = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT status, reason FROM imported_source_lifecycle WHERE source_id = ?")
					.all(firstBody.files[0]?.sourceId) as Array<{
					status: string;
					reason: string;
				}>,
		);
		expect(lifecycle).toEqual([{ status: "unsupported", reason: "imported source replaced" }]);
		expect(
			getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE source_id = ?")
						.get(firstBody.files[0]?.sourceId) as {
						count: number;
					},
			).count,
		).toBe(0);
		expect(loadSourcesConfig(dir).sources).toMatchObject([
			{ kind: "import", providerSettings: { fileName: "new-name.csv" } },
		]);
		expect(loadSourcesConfig(dir).sources).toHaveLength(1);
	});

	it("does not convert generation-guarded cleanup failure into replacement success", () => {
		const source = readFileSync(new URL("../../sources/imports/document-import-service.ts", import.meta.url), "utf8");
		const cleanupFailure = source.indexOf("const removed = removeSourceIfGeneration(replacedSource.id");
		const successResult = source.indexOf('status: "imported"', cleanupFailure);
		expect(cleanupFailure).toBeGreaterThanOrEqual(0);
		expect(successResult).toBeGreaterThan(cleanupFailure);
		expect(source.slice(cleanupFailure, successResult)).toContain("throw new Error");
		expect(source.slice(cleanupFailure, successResult)).not.toContain("logger.warn");
	});

	it("maps an explicit idempotency conflict to 409 without beginning publication", async () => {
		let began = false;
		let completed = false;
		const instance = admittedLocalApp();
		registerImportRoutes(instance, {
			durableImportAdmission: {
				admit: async ({ idempotencyKey }) => {
					throw new ImportAdmissionConflictError(idempotencyKey ?? "missing");
				},
				begin: async () => {
					began = true;
				},
				complete: async () => {
					completed = true;
				},
			},
		});
		const form = formWithFile(new File(["different"], "note.txt"));
		const response = await instance.request("/api/sources/import", {
			method: "POST",
			headers: { "Idempotency-Key": "same-key" },
			body: form,
		});

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "Import admission key conflicts with different content" });
		expect(began).toBe(false);
		expect(completed).toBe(false);
	});

	it("rejects a batch that exceeds the file-count boundary", async () => {
		const form = new FormData();
		for (let index = 0; index < 26; index++)
			form.append("files", new File(["x"], `file-${index}.txt`, { type: "text/plain" }));
		const response = await app().request("/api/sources/import", { method: "POST", body: form });

		expect(response.status).toBe(413);
		expect(await response.json()).toEqual({ error: "Import accepts at most 25 files" });
	});

	it("rejects oversized chunked request bodies before form-data buffering", async () => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(IMPORT_MAX_BATCH_BYTES + 1 * 1024 * 1024 + 1));
				controller.close();
			},
		});
		const request = new Request("http://localhost/api/sources/import", {
			method: "POST",
			headers: { "Content-Type": "multipart/form-data; boundary=import-test" },
			body,
			duplex: "half",
		} as RequestInit & { duplex: "half" });

		const response = await app().request(request);

		expect(response.status).toBe(413);
		expect(await response.json()).toEqual({ error: "Import batch exceeds the 104857600 byte limit" });
	});
});

function admittedLocalApp(): Hono {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		c.set("author", LOCAL_AUTHOR);
		await next();
	});
	return app;
}
