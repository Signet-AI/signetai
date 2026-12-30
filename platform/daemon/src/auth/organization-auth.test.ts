import { initTestDbAccessor } from "../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authCookieNames } from "@signet/core/auth-cookies";
import { Hono } from "hono";
import { closeDbAccessor } from "../db/owner/accessor";
import { parseAuthConfig } from "./config";
import { authCookieSuffix } from "./cookies";
import { createIdentityMiddleware } from "./identity-middleware";
import {
	claimOrganization,
	ensureSetupToken,
	issueSession,
	organizationQuery,
	organizationWrite,
	statement,
} from "./organization-store";
import { generateSecret } from "./tokens";
import { WriteProject } from "../memory/write-project";

let dir = "";
let app: Hono;
let token = "";
let csrf = "";
let userId = "";
const config = parseAuthConfig({ mode: "team" }, "/isolated");
let browserCookies = authCookieNames("0000000000000000", false);
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "org-auth-"));
	await initTestDbAccessor(join(dir, "data.db"), { agentsDir: dir });
	const setup = await ensureSetupToken();
	const result = await claimOrganization({
		setupToken: setup ?? "",
		organizationName: "Example",
		admin: { username: "alice", displayName: "Alice", password: "correct horse battery staple" },
	});
	token = result.accessToken;
	csrf = result.csrf ?? "";
	userId = result.user.id;
	const secret = generateSecret();
	browserCookies = authCookieNames(authCookieSuffix(secret) ?? "", false);
	app = new Hono();
	app.use("*", createIdentityMiddleware(config, secret));
	app.get("/private", (c) => c.json({ userId: c.get("principal")?.userId }));
	app.post("/private", (c) => c.json({ ok: true }));
});
afterEach(async () => {
	await (await import("../db/owner/runtime")).closeDbOwner();
	await closeDbAccessor();
	rmSync(dir, { recursive: true, force: true });
});

describe("organization credential boundary", () => {
	test("team hooks reject transcript paths after authenticating the owner", async () => {
		const { hostRouteGuard } = await import("../http/server/host-route-guard");
		app.use("*", hostRouteGuard);
		app.post("/api/hooks/pre-compaction", (c) => c.json({ reached: true }));
		const body = { agentId: `personal-${userId.slice(4)}`, transcript: "inline evidence" };
		for (const key of ["transcriptPath", "transcript_path", "inline"] as const) {
			const response = await app.request("/api/hooks/pre-compaction", {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify({ ...body, ...(key === "inline" ? {} : { [key]: "/isolated/transcript" }) }),
			});
			expect(response.status).toBe(key === "inline" ? 200 : 403);
			if (key !== "inline") expect(await response.json()).toMatchObject({ reason: "host_operation_local_only" });
		}
	});
	test("A16 hook uploads deny classified sessions before staging", async () => {
		const { registerHookUploadRoutes, hookUploadErrorResponse } = await import("../http/routes/hook-upload-routes");
		const { createHookUpload } = await import("../transcripts/capture/hook-uploads");
		registerHookUploadRoutes(app);
		const agentId = `personal-${userId.slice(4)}`;
		const input = { sessionKey: "classified-upload", harness: "codex", totalBytes: 1, sha256: "a".repeat(64) };
		await organizationWrite([
			statement("INSERT INTO classifications(id,name) VALUES('cls_upload','Upload')"),
			statement("INSERT INTO classification_assignments VALUES('session',?,?,'cls_upload',?,'now')", [
				input.sessionKey,
				agentId,
				userId,
			]),
		]);
		app.post("/api/upload-owner", async (c) => {
			const principal = c.get("principal");
			if (!principal) return c.json({ error: "Authentication required" }, 401);
			try {
				return c.json(await createHookUpload(principal, agentId, input), 201);
			} catch (error) {
				return hookUploadErrorResponse(c, error);
			}
		});
		for (const [path, body] of [
			["/api/upload-owner", {}],
			["/api/hooks/session-end/uploads", input],
		] as const) {
			const response = await app.request(`${path}?agentId=${agentId}`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(response.status).toBe(403);
			expect((await response.json()).reason).toBe("classified_destination");
			for (const table of ["hook_transcript_uploads", "hook_transcript_chunks"])
				expect(await organizationQuery(statement(`SELECT count(*) n FROM ${table}`, [], "get"))).toEqual({ n: 0 });
		}
		await organizationWrite([statement("INSERT INTO classification_audience VALUES('cls_upload','user',?)", [userId])]);
		const admitted = await app.request(`/api/hooks/session-end/uploads?agentId=${agentId}`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify(input),
		});
		expect(admitted.status).toBe(201);
		expect(await organizationQuery(statement("SELECT count(*) n FROM hook_transcript_uploads", [], "get"))).toEqual({
			n: 1,
		});
	});

	test.each([
		"/api/memory/remember",
		"/api/memory/save",
		"/api/hooks/remember",
		"/api/hooks/session-start",
		"/api/hooks/user-prompt-submit",
		"/api/hooks/stop",
		"/api/hooks/session-end",
		"/api/hooks/compaction-complete",
		"/api/documents",
		"/api/sources/import",
		"/api/sources/imports",
	])("A16 rejects blind writes before handlers and side effects: %s", async (path) => {
		const agentId = `personal-${userId.slice(4)}`;
		await organizationWrite([
			statement("INSERT INTO classifications(id,name) VALUES('cls_destination','Destination')"),
			statement("INSERT INTO classification_assignments VALUES('agent',?,?,'cls_destination',?,'now')", [
				agentId,
				agentId,
				userId,
			]),
			statement("CREATE TABLE destination_side_effects(id INTEGER)"),
		]);
		let entered = false;
		app.post(path, async (c) => {
			entered = true;
			await organizationWrite([statement("INSERT INTO destination_side_effects VALUES(1)")]);
			return c.json({ ok: true });
		});
		const response = await app.request(`${path}?agentId=${agentId}`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ agentId, sessionKey: "blind-session", content: "Blind evidence" }),
		});
		expect(response.status).toBe(404);
		const absent = await app.request(`${path}?agentId=unknown-agent`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ agentId: "unknown-agent", sessionKey: "blind-session", content: "Blind evidence" }),
		});
		expect(absent.status).toBe(404);
		const rejected = await response.json();
		expect(rejected).toEqual({ error: "not found", reason: "not_found" });
		expect(rejected).toEqual(await absent.json());
		expect(entered).toBe(false);
		expect(await organizationQuery(statement("SELECT count(*) n FROM destination_side_effects", [], "get"))).toEqual({
			n: 0,
		});
		expect(await organizationQuery(statement("SELECT count(*) n FROM session_transcripts", [], "get"))).toEqual({
			n: 0,
		});
	});
	test("A16 source route bindings are decoded before snapshot import side effects", async () => {
		const agentId = `personal-${userId.slice(4)}`;
		await organizationWrite([
			statement("INSERT INTO classifications(id,name) VALUES('cls_destination','Destination')"),
			statement(
				"INSERT INTO classification_assignments VALUES('source','source:classified',?,'cls_destination',?,'now')",
				[agentId, userId],
			),
		]);
		let entered = false;
		app.post("/api/sources/:sourceId/snapshot/import", (c) => {
			entered = true;
			return c.json({ ok: true });
		});
		const response = await app.request("/api/sources/source%3Aclassified/snapshot/import", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ agentId }),
		});
		expect(response.status).toBe(403);
		expect((await response.json()).reason).toBe("classified_destination");
		expect(entered).toBe(false);
	});
	test("A16 static route names are not interpreted as source destinations", async () => {
		const agentId = `personal-${userId.slice(4)}`;
		await organizationWrite([
			statement("INSERT INTO classifications(id,name) VALUES('cls_destination','Destination')"),
			statement("INSERT INTO classification_assignments VALUES('source','import',?,'cls_destination',?,'now')", [
				agentId,
				userId,
			]),
		]);
		app.post("/api/sources/import", (c) => c.json({ ok: true }));
		const response = await app.request("/api/sources/import", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ agentId }),
		});
		expect(response.status).toBe(200);
	});
	test("A16 owner inheritance rejects principals but permits daemon-internal writes", async () => {
		const agentId = `personal-${userId.slice(4)}`;
		await organizationWrite([
			statement("INSERT INTO classifications(id,name) VALUES('cls_destination','Destination')"),
			statement(
				"INSERT INTO classification_assignments VALUES('session','owner-destination',?,'cls_destination',?,'now')",
				[agentId, userId],
			),
		]);
		const write = (author: string | null) =>
			organizationWrite([
				statement(
					"INSERT INTO memories(id,content,agent_id,author_user_id,compartment_id,created_at,updated_at) VALUES('owner-evidence','Owner evidence',?,?,?,'now','now')",
					[agentId, author, { type: "compartment", scope: { agentId, sessionKey: "owner-destination" } }],
				),
			]);
		app.post("/api/owner-inheritance", async (c) => {
			await write(userId);
			return c.json({ ok: true });
		});
		const denied = await app.request("/api/owner-inheritance", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: "{}",
		});
		expect(denied.status).toBe(403);
		expect((await denied.json()).reason).toBe("classified_destination");
		expect(
			await organizationQuery(statement("SELECT count(*) n FROM memories WHERE id='owner-evidence'", [], "get")),
		).toEqual({ n: 0 });
		expect(await organizationQuery(statement("SELECT count(*) n FROM compartments", [], "get"))).toEqual({ n: 0 });
		await write(null);
		expect(
			await organizationQuery(
				statement("SELECT author_user_id,compartment_id FROM memories WHERE id='owner-evidence'", [], "get"),
			),
		).toEqual({ author_user_id: null, compartment_id: expect.any(Number) });
	});
	test("A16 classified session denies outsiders and audience retries dedupe", async () => {
		const { registerMemoryRoutes } = await import("../http/routes/memory-routes");
		let embeddingCalls = 0;
		registerMemoryRoutes(app, {
			fetchEmbedding: async () => {
				embeddingCalls++;
				return null;
			},
		});
		const agentId = `personal-${userId.slice(4)}`;
		await organizationWrite([
			statement("INSERT INTO classifications(id,name) VALUES('cls_destination','Destination')"),
			statement(
				"INSERT INTO classification_assignments VALUES('session','blind-session',?,'cls_destination',?,'now')",
				[agentId, userId],
			),
		]);
		const post = () =>
			app.request("/api/memory/remember", {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					"x-signet-session-key": "blind-session",
				},
				body: JSON.stringify({
					agentId,
					sessionKey: "blind-session",
					content: "Blind evidence",
					idempotencyKey: "destination-retry",
				}),
			});
		const denied = await post();
		expect(denied.status).toBe(403);
		expect((await denied.json()).reason).toBe("classified_destination");
		expect(embeddingCalls).toBe(0);
		expect(await organizationQuery(statement("SELECT count(*) n FROM memories", [], "get"))).toEqual({ n: 0 });
		await organizationWrite([
			statement("INSERT INTO classification_audience VALUES('cls_destination','user',?)", [userId]),
		]);
		const first = await post();
		expect(first.status).toBe(200);
		const memory = await first.json();
		expect(
			await organizationQuery(
				statement(
					"SELECT m.author_user_id, cm.classification_id FROM memories m JOIN compartment_members cm ON cm.compartment_id=m.compartment_id WHERE m.id=?",
					[memory.id],
					"get",
				),
			),
		).toEqual({ author_user_id: userId, classification_id: "cls_destination" });
		const second = await post();
		expect(second.status).toBe(200);
		expect(await second.json()).toMatchObject({ id: memory.id, deduped: true });
		await organizationWrite([
			statement("DELETE FROM classification_audience WHERE classification_id='cls_destination'"),
		]);
		const revoked = await post();
		expect(revoked.status).toBe(403);
		expect((await revoked.json()).reason).toBe("classified_destination");
		expect(await organizationQuery(statement("SELECT count(*) n FROM memories", [], "get"))).toEqual({ n: 1 });
	});
	test("A14 hidden hash duplicates write fresh rows and an author's idempotent retry returns its write", async () => {
		const { registerMemoryRoutes } = await import("../http/routes/memory-routes");
		registerMemoryRoutes(app, { fetchEmbedding: async () => null });
		const agentId = `personal-${userId.slice(4)}`;
		for (const idempotencyKey of [undefined, "hidden-write-key"]) {
			const content = `Identical classified evidence ${idempotencyKey ?? "hash"}`;
			const post = () =>
				app.request("/api/memory/remember", {
					method: "POST",
					headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					body: JSON.stringify({ content, agentId, idempotencyKey }),
				});
			const first = await post();
			expect(first.status).toBe(200);
			const hidden = await first.json();
			const detail = await app.request(`/api/memory/${hidden.id}`, {
				headers: { authorization: `Bearer ${token}` },
			});
			expect(detail.status).toBe(200);
			const projection = await detail.json();
			expect(projection).not.toHaveProperty("idempotency_key");
			expect(projection).not.toHaveProperty("idempotencyKey");
			await organizationWrite([
				statement("INSERT OR IGNORE INTO classifications(id,name) VALUES('cls_hidden','Hidden')"),
				statement("INSERT OR IGNORE INTO compartments(key,created_at) VALUES('cls_hidden','now')"),
				statement(
					"INSERT OR IGNORE INTO compartment_members SELECT id,'cls_hidden' FROM compartments WHERE key='cls_hidden'",
				),
				statement(
					"UPDATE memories SET compartment_id=(SELECT id FROM compartments WHERE key='cls_hidden') WHERE id=?",
					[hidden.id],
				),
			]);
			const fresh = await post();
			expect(fresh.status).toBe(200);
			const result = await fresh.json();
			if (idempotencyKey) {
				expect(result).toEqual({ id: hidden.id, deduped: true });
				expect(
					(await app.request(`/api/memory/${hidden.id}`, { headers: { authorization: `Bearer ${token}` } })).status,
				).toBe(404);
				expect(
					await organizationQuery(
						statement("SELECT count(*) AS n FROM memories WHERE content=? AND agent_id=?", [content, agentId], "get"),
					),
				).toEqual({ n: 1 });
				continue;
			}
			expect(result.id).toEqual(expect.any(String));
			expect(result.id).not.toBe(hidden.id);
			expect(result.deduped).not.toBe(true);
			expect(
				await organizationQuery(
					statement("SELECT count(*) AS n FROM memories WHERE content=? AND agent_id=?", [content, agentId], "get"),
				),
			).toEqual({ n: 2 });
			const retry = await post();
			expect((await retry.json()).id).toBe(result.id);
		}
	});
	test("cross-agent message content inherits the sender session and admitted author", async () => {
		await organizationWrite([
			statement("INSERT INTO classifications(id,name) VALUES('cls_hr','HR')"),
			statement(
				"INSERT INTO classification_assignments VALUES('session','classified-sender','default','cls_hr',?,'now')",
				[userId],
			),
		]);
		const { createAgentMessageAsync } = await import("../agents/cross-agent/messages");
		const message = await createAgentMessageAsync({
			fromAgentId: "default",
			fromSessionKey: "classified-sender",
			toAgentId: "default",
			content: "classifiedmessage",
			author: { userId, credential: "session:test" },
		});
		expect(
			await organizationQuery(
				statement("SELECT compartment_id,author_user_id FROM cross_agent_messages WHERE id=?", [message.id], "get"),
			),
		).toEqual({ compartment_id: expect.any(Number), author_user_id: userId });
	});
	test("R2 attribution does not manufacture organization jobs", async () => {
		const { createAgentMessageAsync } = await import("../agents/cross-agent/messages");
		await createAgentMessageAsync({
			fromAgentId: "default",
			toAgentId: "default",
			content: "Author context",
			author: { userId, credential: "session:test" },
		});
		expect(
			await organizationQuery(
				statement("SELECT COUNT(*) AS n FROM org_jobs WHERE kind='write_attribution'", [], "get"),
			),
		).toEqual({ n: 0 });
	});

	test("R16 workspace native notes require an administrator", async () => {
		await organizationWrite([statement("UPDATE users SET role='member' WHERE id=?", [userId])]);
		const { registerMemoryRoutes } = await import("../http/routes/memory-routes");
		registerMemoryRoutes(app);
		const response = await app.request("/api/memory/codex-native-note", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ content: "Workspace native note" }),
		});
		expect(response.status).toBe(403);
	});

	test("R2 reflection answers resolve the personal agent and principal author", async () => {
		const { registerReflectionRoutes } = await import("../http/routes/reflection-routes");
		registerReflectionRoutes(app, { agentsDir: dir });
		const agentId = `personal-${userId.slice(4)}`;
		await organizationWrite([
			statement(
				"INSERT INTO daily_reflections(id,agent_id,date,question) VALUES ('review-reflection',?,date('now'),'What matters?')",
				[agentId],
			),
		]);
		const response = await app.request("/api/reflections/review-reflection/answer?agentId=default", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ answer: "An attributed reflection answer" }),
		});
		expect(response.status).toBe(200);
		const result = await response.json();
		expect(
			await organizationQuery(
				statement("SELECT agent_id,author_user_id FROM memories WHERE id=?", [result.memoryId], "get"),
			),
		).toEqual({ agent_id: agentId, author_user_id: userId });
	});
	test("R2 compaction summaries retain their explicit principal author", async () => {
		const { commitCompactionFixture } = await import("../../test-support/compaction");
		const { getDbAccessor } = await import("../db/owner/accessor");
		const { getDbOwnerForAccessor } = await import("../db/owner/runtime");
		const { isolationPrincipal } = await import("./principal");
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		const agentId = `personal-${userId.slice(4)}`;
		app.post("/compaction-fixture", async (c) => {
			const principal = c.get("principal");
			if (!principal) return c.json({ saved: false }, 403);
			return c.json({
				saved: await commitCompactionFixture(owner, {
					agentId,
					principal: isolationPrincipal(principal),
					author: c.get("author"),
					sessionKey: null,
					harness: "test",
					project: null,
					summary: "An attributed summary",
					summaryId: "review-summary",
					now: new Date().toISOString(),
				}),
			});
		});
		const response = await app.request("/compaction-fixture", {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ saved: true });
		expect(
			await organizationQuery(statement("SELECT author_user_id FROM memories WHERE id='review-summary'", [], "get")),
		).toEqual({ author_user_id: userId });
	});
	test("classified hook speaker binding inherits before the empty transcript insert", async () => {
		const agentId = `personal-${userId.slice(4)}`;
		await organizationWrite([
			statement("INSERT INTO classifications(id,name) VALUES('cls_hr','HR')"),
			statement("INSERT INTO classification_audience VALUES('cls_hr','user',?)", [userId]),
			statement("INSERT INTO classification_assignments VALUES('agent',?,?,'cls_hr',?,'now')", [
				agentId,
				agentId,
				userId,
			]),
		]);
		app.post("/api/hooks/session-start", (c) => c.json({ ok: true }));
		const response = await app.request("/api/hooks/session-start", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ sessionKey: "classified-bound", harness: "test" }),
		});
		expect(response.status).toBe(200);
		expect(
			await organizationQuery(
				statement(
					"SELECT speaker_user_id,compartment_id FROM session_transcripts WHERE session_key='classified-bound'",
					[],
					"get",
				),
			),
		).toEqual({ speaker_user_id: userId, compartment_id: expect.any(Number) });
	});
	test("a hook binds its speaker to a stored session that has no turns", async () => {
		const agentId = `personal-${userId.slice(4)}`;
		await organizationWrite([
			statement(
				"INSERT INTO session_transcripts(agent_id,session_key,content,harness,created_at,turn_storage) VALUES(?,'empty-rows','','test','now',1)",
				[agentId],
			),
		]);
		app.post("/api/hooks/session-start", (c) => c.json({ ok: true }));
		const response = await app.request("/api/hooks/session-start", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ sessionKey: "empty-rows", harness: "test" }),
		});
		expect(response.status).toBe(200);
		expect(
			await organizationQuery(
				statement("SELECT speaker_user_id FROM session_transcripts WHERE session_key='empty-rows'", [], "get"),
			),
		).toEqual({ speaker_user_id: userId });
	});
	test("R2 compaction binds the session speaker before the handler", async () => {
		app.post("/api/hooks/compaction-complete", (c) => c.json({ ok: true }));
		const response = await app.request("/api/hooks/compaction-complete", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ sessionKey: "review-compaction", harness: "test", summary: "Summary" }),
		});
		expect(response.status).toBe(200);
		expect(
			await organizationQuery(
				statement("SELECT speaker_user_id FROM session_transcripts WHERE session_key='review-compaction'", [], "get"),
			),
		).toEqual({ speaker_user_id: userId });
	});

	test("documents retain the resolved personal agent and principal author", async () => {
		const { registerMemoryRoutes } = await import("../http/routes/memory-routes");
		registerMemoryRoutes(app);
		const response = await app.request("/api/documents", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ source_type: "text", content: "Document authorship evidence", agentId: "default" }),
		});
		expect(response.status).toBe(201);
		const body = await response.json();
		expect(
			await organizationQuery(
				statement("SELECT author_user_id,agent_id FROM documents WHERE id = ?", [body.id], "get"),
			),
		).toEqual({ author_user_id: userId, agent_id: `personal-${userId.slice(4)}` });
		expect(
			await organizationQuery(
				statement(
					"SELECT actor_user_id FROM audit_events WHERE action = 'document.created' AND target_id = ?",
					[body.id],
					"get",
				),
			),
		).toEqual({ actor_user_id: userId });
	});
	test("file import rejects a missing author before source registration", async () => {
		const { importDocument } = await import("../sources/imports/document-import-service");
		const input = {
			author: { userId, credential: "session:source" },
			fileName: "missing.md",
			bytes: new TextEncoder().encode("No author"),
			agentId: `personal-${userId.slice(4)}`,
			workspaceRoot: dir,
		};
		Reflect.deleteProperty(input, "author");
		await expect(importDocument(input)).rejects.toThrow("A write requires an explicit author");
		expect((await import("node:fs")).existsSync(join(dir, "sources.json"))).toBe(false);
	});
	test("file imports retain the explicit principal on their evidence artifacts", async () => {
		const { importDocument } = await import("../sources/imports/document-import-service");
		const result = await importDocument({
			fileName: "authored.txt",
			bytes: new TextEncoder().encode("Authored file import evidence"),
			workspaceRoot: dir,
			agentId: "default",
			author: { userId, credential: "session:test" },
			principal: { kind: "local" },
		});
		if (result.status.status !== "imported") throw new Error("Expected imported evidence");
		expect(
			await organizationQuery(
				statement(
					"SELECT DISTINCT author_user_id FROM memory_artifacts WHERE source_id = ?",
					[result.status.sourceId],
					"all",
				),
			),
		).toEqual([{ author_user_id: userId }]);
	});

	test("POST recall resolves a readable personal agent without requiring act-as", async () => {
		const { id } = await import("./organization-store");
		const other = id("usr");
		await organizationWrite([
			statement("INSERT INTO users (id,username,display_name,role) VALUES (?,'other','Other','member')", [other]),
			statement(
				"INSERT INTO agents (id,name,kind,owner_user_id,read_policy,created_at,updated_at) VALUES ('other-personal','Other','personal',?,'isolated',datetime('now'),datetime('now'))",
				[other],
			),
		]);
		app.post("/api/memory/recall", (c) => c.json({ ok: true }));
		const response = await app.request("/api/memory/recall", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ agentId: "other-personal" }),
		});
		expect(response.status).toBe(200);
	});

	test("cross-agent message creation carries its principal through the DB owner", async () => {
		const { createAgentMessageAsync } = await import("../agents/cross-agent/messages");
		const author = { userId, credential: "session:test" };
		const message = await createAgentMessageAsync({
			fromAgentId: "default",
			toAgentId: "default",
			content: "Owned message",
			author,
		});
		expect(
			await organizationQuery(
				statement(
					"SELECT actor_user_id AS userId,actor_credential AS credential FROM audit_events WHERE target_id=? AND action='message.created'",
					[message.id],
					"get",
				),
			),
		).toEqual(author);
	});
	test("Dreaming pass admission records the initiating principal without changing claim authorship", async () => {
		const { createDreamingPass } = await import("../dreaming/passes/dreaming");
		const { getDbAccessor } = await import("../db/owner/accessor");
		const author = { userId, credential: "session:test" };
		const passId = await createDreamingPass(
			getDbAccessor(),
			`personal-${userId.slice(4)}`,
			"incremental",
			{ text: "test policy", source: "custom" },
			author,
		);
		expect(
			await organizationQuery(
				statement(
					"SELECT actor_user_id AS userId,actor_credential AS credential FROM audit_events WHERE target_id=? AND action='dreaming.started'",
					[passId],
					"get",
				),
			),
		).toEqual(author);
	});
	test("ontology proposal writes retain the explicit principal author", async () => {
		const { createOntologyProposal } = await import("../ontology/proposals/proposals");
		const { getDbAccessor } = await import("../db/owner/accessor");
		const proposal = await createOntologyProposal(getDbAccessor(), {
			agentId: `personal-${userId.slice(4)}`,
			operation: "create_entity",
			payload: { name: "Actor" },
			createdBy: `user:${userId}`,
			author: { userId, credential: "session:test" },
		});
		expect(
			await organizationQuery(
				statement("SELECT author_user_id FROM ontology_proposals WHERE id = ?", [proposal.id], "get"),
			),
		).toEqual({ author_user_id: userId });
	});
	test("board projections retain their principal author across projection retries", async () => {
		const { createBoardThread, drainBoardProjections } = await import("../agents/board/board");
		const author = { userId, credential: "session:test" };
		const result = await createBoardThread({
			viewer: { kind: "operator" },
			author: { agentId: "default", principalAuthor: author },
			topic: "authorship",
			title: "Authored thread",
			body: "Principal-authored board evidence",
		});
		await drainBoardProjections();
		expect(
			await organizationQuery(
				statement("SELECT author_user_id FROM memory_artifacts WHERE source_external_id = ?", [result.post.id], "get"),
			),
		).toEqual({ author_user_id: userId });
	});
	test("queued transcript imports retain their principal author through the durable admission record", async () => {
		const { createJob } = await import("../transcripts/import/store");
		const jobId = crypto.randomUUID();
		const session = await organizationQuery<{ id: string } | null>(
			statement("SELECT id FROM auth_sessions WHERE user_id=? ORDER BY id LIMIT 1", [userId], "get"),
		);
		if (!session) throw new Error("Missing claimed owner session");
		const author = { userId, credential: `session:${session.id}` };
		await createJob({
			jobId,
			agentId: "default",
			principal: {
				kind: "user",
				userId,
				credential: { kind: "session", id: session.id },
				role: "admin",
				permissions: ["remember", "recall", "modify", "forget", "documents"],
				compliance: false,
				sessionId: session.id,
				sourceKeyId: null,
				boundAgentId: null,
				allowedProjects: null,
			},
		});
		expect(
			await organizationQuery(
				statement(
					"SELECT author_user_id AS userId,author_credential AS credential FROM source_import_jobs WHERE id=? AND agent_id='default'",
					[jobId],
					"get",
				),
			),
		).toEqual(author);
		expect(
			await organizationQuery(
				statement("SELECT id FROM source_import_jobs WHERE id=? AND agent_id='different'", [jobId], "get"),
			),
		).toBeNull();
		const { buildCompletedTranscriptCommit, commitCompletedTranscriptBatchInTx } = await import(
			"../transcripts/import/commit"
		);
		const { signetExportV1Adapter } = await import("../transcripts/import/adapter");
		const { runWriteTxAsync, getDbAccessor } = await import("../db/owner/accessor");
		const record = signetExportV1Adapter.parse({
			source: "signet",
			id: "imported-original",
			harness: "test",
			agent_id: "default",
			session_key: "original",
			project: null,
			timestamp: new Date().toISOString(),
			message_count: 1,
			messages: [{ role: "user", content: "Original named author remains in this evidence" }],
		});
		const commit = buildCompletedTranscriptCommit(record, {
			author,
			agentId: "default",
			sourceId: "import-source",
			sourceRecordId: "source-record",
		});
		await runWriteTxAsync(getDbAccessor(), (db) => commitCompletedTranscriptBatchInTx(db, [{ ...commit, author }]));
		expect(
			await organizationQuery(
				statement(
					"SELECT speaker_user_id FROM session_transcripts WHERE session_key = ?",
					[commit.canonicalKey],
					"get",
				),
			),
		).toEqual({ speaker_user_id: userId });
	});
	test("legacy team rejects empty-scoped members while claimed organizations reject HMAC credentials", async () => {
		const { createToken } = await import("./tokens");
		const signingSecret = generateSecret();
		const identityApp = new Hono();
		identityApp.use("*", createIdentityMiddleware(config, signingSecret));
		identityApp.get("/api/private", (c) => c.json({ ok: true }));
		const empty = createToken(signingSecret, { sub: "legacy-member", role: "member", scope: {} }, 60);
		expect(
			await (await identityApp.request("/api/private", { headers: { authorization: `Bearer ${empty}` } })).json(),
		).toMatchObject({ reason: "legacy_token" });
		await organizationWrite([statement("UPDATE organization SET claimed_at = NULL")]);
		const denied = await identityApp.request("/api/private", { headers: { authorization: `Bearer ${empty}` } });
		expect(denied.status).toBe(401);
		expect(await denied.json()).toMatchObject({ reason: "empty_scope" });
		const scoped = createToken(
			signingSecret,
			{ sub: "legacy-member", role: "member", scope: { agent: "default" } },
			60,
		);
		expect((await identityApp.request("/api/private", { headers: { authorization: `Bearer ${scoped}` } })).status).toBe(
			200,
		);
	});
	test("transcript artifact projections inherit the durable session speaker, not file metadata", async () => {
		const { dbOwnerSourceArtifactUpsert } = await import("../db/owner/runtime");
		await organizationWrite([
			statement(
				"INSERT INTO session_transcripts (agent_id,session_key,content,harness,created_at,speaker_user_id) VALUES ('default','speaker-session','User: hello','test',?,?)",
				[new Date().toISOString(), userId],
			),
		]);
		const now = new Date().toISOString();
		await dbOwnerSourceArtifactUpsert(
			{
				fields: {
					agentId: "default",
					sourcePath: "transcript.md",
					sourceSha256: "speaker-hash",
					sourceKind: "transcript",
					sessionId: "speaker-session",
					sessionKey: "speaker-session",
					sessionToken: "speaker-session",
					project: null,
					harness: "test",
					capturedAt: now,
					startedAt: null,
					endedAt: null,
					manifestPath: null,
					sourceNodeId: null,
					memorySentence: null,
					memorySentenceQuality: null,
					content: "User: hello",
					updatedAt: now,
					sourceMtimeMs: null,
					sourceId: null,
					sourceRoot: null,
					sourceExternalId: null,
					sourceParentPath: null,
					sourceMetaJson: null,
				},
			},
			{ operation: "test.artifact-author", lane: "write", deadlineMs: 30_000 },
		);
		expect(
			await organizationQuery(
				statement("SELECT author_user_id FROM memory_artifacts WHERE source_path = 'transcript.md'", [], "get"),
			),
		).toEqual({ author_user_id: userId });
	});
	test("sliding browser sessions renew the HttpOnly cookie and server expiry together", async () => {
		await organizationWrite([
			statement("UPDATE auth_sessions SET access_expires_at = ?,last_used_at = ? WHERE user_id = ?", [
				new Date(Date.now() + 86400_000).toISOString(),
				new Date(Date.now() - 120_000).toISOString(),
				userId,
			]),
		]);
		const startedAt = Date.now();
		const res = await app.request("/private", {
			headers: { cookie: `${browserCookies.session}=${token}; signet_csrf=${csrf}` },
		});
		const finishedAt = Date.now();
		expect(res.status).toBe(200);
		const cookie = res.headers.getSetCookie().find((value) => /^signet_session_[0-9a-f]{16}=/.test(value));
		if (!cookie) throw new Error("Sliding session cookie missing");
		expect(cookie).toContain("HttpOnly");
		const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)?.[1]);
		const renewed = await organizationQuery<{ access_expires_at: string } | null>(
			statement("SELECT access_expires_at FROM auth_sessions WHERE user_id=?", [userId], "get"),
		);
		if (!renewed) throw new Error("Sliding session row missing");
		const expiresAt = Date.parse(renewed.access_expires_at);
		expect(expiresAt).toBeGreaterThanOrEqual(startedAt + 604800_000);
		expect(expiresAt).toBeLessThanOrEqual(finishedAt + 604800_000);
		expect(maxAge).toBeGreaterThanOrEqual(Math.floor((expiresAt - finishedAt) / 1000));
		expect(maxAge).toBeLessThanOrEqual(Math.floor((expiresAt - startedAt) / 1000));
	});
	test("read audit is bounded, durable after flush, and prunes expired rows in batches", async () => {
		const { bufferReadAudit, flushReadAudit, auditRuntimeStatus, pruneAudit } = await import("./organization-runtime");
		const { localPrincipal } = await import("./principal");
		const p = localPrincipal();
		const before = auditRuntimeStatus().dropped;
		for (let i = 0; i < 10_003; i++) bufferReadAudit(p, "/api/memories", "default", 1);
		expect(auditRuntimeStatus().queued).toBe(10_000);
		expect(auditRuntimeStatus().dropped - before).toBe(3);
		await flushReadAudit();
		expect(auditRuntimeStatus().queued).toBe(0);
		expect(
			await organizationQuery(
				statement("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'content.read'", [], "get"),
			),
		).toEqual({ n: 10_000 });
		expect(
			await organizationQuery(
				statement(
					"SELECT json_extract(detail_json,'$.count') AS n FROM audit_events WHERE action = 'audit.dropped'",
					[],
					"get",
				),
			),
		).toEqual({ n: 3 });
		await organizationWrite([
			statement(
				"INSERT INTO audit_events (id,at,action,outcome) VALUES ('expired','2000-01-01T00:00:00.000Z','fixture','ok')",
			),
		]);
		await pruneAudit();
		expect(
			await organizationQuery(statement("SELECT id FROM audit_events WHERE id = 'expired'", [], "get")),
		).toBeNull();
	});
	test("a revoked session cannot authenticate on the next request", async () => {
		await organizationWrite([
			statement("UPDATE auth_sessions SET revoked_at = ?,revoked_reason = 'revoked' WHERE user_id = ?", [
				new Date().toISOString(),
				userId,
			]),
		]);
		const response = await app.request("/private", { headers: { authorization: `Bearer ${token}` } });
		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({ reason: "revoked" });
	});
	test("evidence writes persist an explicit principal author", async () => {
		const { txIngestEnvelope } = await import("../../test-support/memory-fixture");
		const { runWriteTxAsync } = await import("../db/owner/accessor");
		const { getDbAccessor } = await import("../db/owner/accessor");
		await runWriteTxAsync(getDbAccessor(), (db) =>
			txIngestEnvelope(db, {
				id: "authored",
				content: "hello",
				contentHash: "hello",
				who: "user",
				why: null,
				project: WriteProject.fromSource(null),
				importance: 0.5,
				type: "fact",
				tags: null,
				pinned: 0,
				sourceType: "manual",
				sourceId: null,
				agentId: "default",
				createdAt: new Date().toISOString(),
				author: { userId, credential: "session:test" },
			}),
		);
		expect(
			await organizationQuery(statement("SELECT author_user_id FROM memories WHERE id = 'authored'", [], "get")),
		).toEqual({ author_user_id: userId });
		const { txForgetMemory } = await import("../../test-support/memory-fixture");
		const session = await organizationQuery<{ id: string }>(
			statement("SELECT id FROM auth_sessions WHERE user_id=? ORDER BY id LIMIT 1", [userId], "get"),
		);
		if (!session) throw new Error("Missing claimed owner session");
		const author = { userId, credential: `session:${session.id}` };
		await runWriteTxAsync(getDbAccessor(), (db) =>
			txForgetMemory(db, {
				memoryId: "authored",
				reason: "test",
				changedBy: `user:${userId}`,
				changedAt: new Date().toISOString(),
				force: false,
				ctx: {
					author,
					readScope: {
						organizationMode: true,
						reach: { kind: "own", agentId: "default" },
						compartments: [],
						projects: null,
						source: {
							reader: {
								principal: {
									kind: "user",
									userId,
									credential: { kind: "session", id: session.id },
									role: "admin",
									permissions: ["forget"],
									compliance: false,
									sessionId: session.id,
									sourceKeyId: null,
									boundAgentId: null,
									allowedProjects: null,
								},
								requestedReach: { kind: "own", agentId: "default" },
								projects: null,
								now: new Date().toISOString(),
							},
						},
					},
				},
			}),
		);
		expect(
			await organizationQuery(
				statement(
					"SELECT actor_user_id,actor_credential,agent_id FROM audit_events WHERE action = 'memory.deleted' AND target_id = 'authored'",
					[],
					"get",
				),
			),
		).toEqual({ actor_user_id: userId, actor_credential: author.credential, agent_id: "default" });
	});
	test("a session resolves its user from server state and deactivation takes effect on the next request", async () => {
		expect(await (await app.request("/private", { headers: { authorization: `Bearer ${token}` } })).json()).toEqual({
			userId,
		});
		await organizationWrite([statement("UPDATE users SET status = 'deactivated' WHERE id = ?", [userId])]);
		const response = await app.request("/private", { headers: { authorization: `Bearer ${token}` } });
		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({ reason: "user_deactivated" });
	});
	test("cookie writes require matching server-bound CSRF; bearer writes do not", async () => {
		const cookie = `${browserCookies.session}=${token}; ${browserCookies.csrf}=${csrf}`;
		expect((await app.request("/private", { method: "POST", headers: { cookie } })).status).toBe(403);
		expect((await app.request("/private", { method: "POST", headers: { cookie, "x-signet-csrf": csrf } })).status).toBe(
			200,
		);
		expect(
			(await app.request("/private", { method: "POST", headers: { authorization: `Bearer ${token}` } })).status,
		).toBe(200);
	});
	test("device revocation is effective without a credential cache window", async () => {
		await organizationWrite([statement("INSERT INTO devices(id,user_id,name) VALUES ('dev_a',?,'Laptop')", [userId])]);
		const session = await issueSession(userId, "cli", "dev_a");
		expect(
			(await app.request("/private", { headers: { authorization: `Bearer ${session.accessToken}` } })).status,
		).toBe(200);
		await organizationWrite([
			statement("UPDATE devices SET revoked_at = ? WHERE id = 'dev_a'", [new Date().toISOString()]),
		]);
		const res = await app.request("/private", { headers: { authorization: `Bearer ${session.accessToken}` } });
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ reason: "device_revoked" });
	});
	test("the local socket authenticates a presented credential and fails closed on a bad one", async () => {
		const { bindLocalEndpoint } = await import("../http/server/local-endpoint");
		const { id } = await import("./organization-store");
		const member = id("usr");
		await organizationWrite([
			statement("INSERT INTO users (id,username,display_name,role) VALUES (?,'member','Member','member')", [member]),
		]);
		const memberSession = await issueSession(member, "cli");
		const revokedSession = await issueSession(userId, "cli");
		await organizationWrite([
			statement("UPDATE auth_sessions SET revoked_at = ?,revoked_reason = 'revoked' WHERE id = ?", [
				new Date().toISOString(),
				revokedSession.sessionId,
			]),
		]);
		app.get("/api/socket-principal", (c) => {
			const p = c.get("principal");
			return c.json({ kind: p.kind, userId: p.userId, role: p.role, credential: p.credential.kind });
		});
		const { createKey, revokeKey } = await import("./organization-operations");
		app.post("/api/test-key", async (c) =>
			c.json(
				await createKey(
					c.get("principal"),
					{ name: "socket", permissions: ["recall"], expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
					false,
				),
			),
		);
		app.post("/api/test-key/:id/revoke", async (c) => c.json(await revokeKey(c.get("principal"), c.req.param("id"))));
		const keyFor = async (bearer: string) => {
			const created = await app.request("/api/test-key", {
				method: "POST",
				headers: { authorization: `Bearer ${bearer}` },
			});
			expect(created.status).toBe(200);
			const body: { key: { id: string }; secret: string } = await created.json();
			return body;
		};
		const ownerKey = await keyFor(token);
		const revokedKey = await keyFor(token);
		expect(
			(
				await app.request(`/api/test-key/${revokedKey.key.id}/revoke`, {
					method: "POST",
					headers: { authorization: `Bearer ${token}` },
				})
			).status,
		).toBe(200);
		const path = join(dir, "s", "daemon.sock");
		const endpoint = await bindLocalEndpoint(path, (request, env) => app.fetch(request, env));
		const get = (authorization?: string) =>
			new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
				const req = httpRequest(
					{
						socketPath: path,
						path: "/api/socket-principal",
						headers: authorization ? { authorization } : {},
					},
					(res) => {
						let text = "";
						res.setEncoding("utf8");
						res.on("data", (chunk: string) => {
							text += chunk;
						});
						res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
					},
				);
				req.on("error", reject);
				req.end();
			});
		try {
			expect(await get()).toEqual({
				status: 200,
				body: { kind: "local", userId: null, role: "admin", credential: "local" },
			});
			expect(await get(`Bearer ${token}`)).toEqual({
				status: 200,
				body: { kind: "user", userId, role: "admin", credential: "session" },
			});
			expect(await get(`Bearer ${memberSession.accessToken}`)).toEqual({
				status: 200,
				body: { kind: "user", userId: member, role: "member", credential: "session" },
			});
			expect(await get(`Bearer ${ownerKey.secret}`)).toMatchObject({
				status: 200,
				body: { kind: "user", userId, credential: "api_key" },
			});
			for (const [authorization, reason] of [
				[`Bearer ${revokedSession.accessToken}`, "revoked"],
				[`Bearer ${revokedKey.secret}`, "revoked"],
				["Bearer sig_ses_forged", "invalid_credential"],
				["Bearer not-a-signet-credential", "legacy_token"],
				["Basic b3duZXI6cGFzc3dvcmQ=", "missing_credential"],
			] as const) {
				const refused = await get(authorization);
				expect(refused.status).toBe(401);
				expect(refused.body).toMatchObject({ reason });
			}
		} finally {
			await endpoint.close();
		}
	});
	test("claim consumes the setup token atomically", async () => {
		expect(await ensureSetupToken()).toBeNull();
		expect(await organizationQuery(statement("SELECT setup_token_hash FROM organization", [], "get"))).toEqual({
			setup_token_hash: null,
		});
	});
});

test("trusted proxy HTTPS selects secure cookies and accepts its canonical public origin", async () => {
	const { authCookies } = await import("./cookies");
	const proxySecret = generateSecret();
	const probe = new Hono();
	probe.use(
		"*",
		createIdentityMiddleware(parseAuthConfig({ mode: "team", trustedProxies: ["127.0.0.1"] }, "/unused"), proxySecret),
	);
	probe.post("/api/auth/login", (c) => c.json(authCookies(c)));
	for (const peer of ["127.0.0.1", "::ffff:127.0.0.1"]) {
		const response = await probe.fetch(
			new Request("http://daemon.invalid/api/auth/login", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: "https://public.example",
					"x-forwarded-proto": "https",
					"x-forwarded-host": "public.example:443",
				},
				body: "{}",
			}),
			{ incoming: { socket: { remoteAddress: peer } } },
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			secure: true,
			...authCookieNames(authCookieSuffix(proxySecret) ?? "", true),
		});
	}
});
test("team authentication accepts public_url but not the development Origin exception", async () => {
	await organizationWrite([statement("UPDATE organization SET public_url='https://public.example' WHERE id=1")]);
	const probe = new Hono();
	probe.use("*", createIdentityMiddleware(config, null));
	probe.post("/api/auth/login", (c) => c.json({ ok: true }));
	for (const [origin, status] of [
		["https://public.example", 200],
		["http://localhost:5173", 403],
	] as const) {
		const response = await probe.request("http://daemon.invalid/api/auth/login", {
			method: "POST",
			headers: { "content-type": "application/json", origin },
			body: "{}",
		});
		expect(response.status).toBe(status);
	}
});
