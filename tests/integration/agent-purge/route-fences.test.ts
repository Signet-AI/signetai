import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { convertOverSocket, invite, login, personalDaemon } from "../org-mode/conversion-support.ts";
import { record, request, success, text, until } from "../org-mode/http.ts";

test("member stays authenticated after a personal agent purge", async () => {
	const daemon = await personalDaemon();
	try {
		await convertOverSocket(daemon);
		const admin = await login(daemon, "alice");
		const bob = await invite(daemon, admin, "personal-fixture", "member");
		const original = success(await request(daemon.origin, "/api/auth/whoami", bob), "identity before purge");
		const agentId = text(record(original.agents).defaultWrite);
		success(await request(daemon.origin, `/api/agents/${agentId}`, admin, "PATCH", { archived: true }), "archive");
		const jobId = text(
			success(await request(daemon.origin, `/api/org/agents/${agentId}/purge`, admin, "POST", {}), "purge").jobId,
		);
		await until(
			async () =>
				success(await request(daemon.origin, `/api/org/jobs/${jobId}`, admin), "job status").status === "complete",
			"purge complete",
			10_000,
		);
		const after = await request(daemon.origin, "/api/auth/whoami", bob);
		expect(after.status, JSON.stringify(after.body)).toBe(200);
		const user = record(after.body);
		expect(record(user.user).id).toBe(record(original.user).id);
		const newAgent = text(record(user.agents).defaultWrite);
		expect(newAgent).not.toBe(agentId);
		expect(
			record(success(await request(daemon.origin, "/api/auth/whoami", bob), "identity after reload").agents)
				.defaultWrite,
		).toBe(newAgent);
	} catch (error) {
		console.error(daemon.stderr.slice(-12000));
		throw error;
	} finally {
		await daemon.dispose();
	}
}, 90_000);

test("retired local agent can be purged without restoring it", async () => {
	const daemon = await personalDaemon();
	try {
		const agentId = "retired-route-fixture";
		success(await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId }), "create");
		success(
			await request(daemon.origin, "/api/memory/remember", {}, "POST", { agentId, content: "Retired route fixture" }),
			"remember",
		);
		success(await request(daemon.origin, `/api/agents/${agentId}`, {}, "DELETE"), "archive/remove");
		const result = await request(daemon.origin, `/api/agents/${agentId}?purge=true`, {}, "DELETE");
		expect(result.status, JSON.stringify(result.body)).toBe(200);
		expect(result.body).toMatchObject({ purged: true, rows: { memories: 1 } });
		expect((await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId })).status).toBe(409);
	} catch (error) {
		console.error(daemon.stderr.slice(-12000));
		throw error;
	} finally {
		await daemon.dispose();
	}
}, 90_000);

test("agent purge erases compaction files and rows even without a captured transcript", async () => {
	const daemon = await personalDaemon();
	try {
		const agentId = "compaction-only";
		success(await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId }), "create");
		success(
			await request(daemon.origin, "/api/hooks/compaction-complete", {}, "POST", {
				agentId,
				harness: "codex",
				sessionKey: "compaction-only-session",
				summary: "Compaction evidence fixture",
			}),
			"compact",
		);
		const db = new Database(join(daemon.workspace, "data", "signet.db"), { readonly: true });
		try {
			expect(db.query("SELECT 1 FROM session_transcripts WHERE agent_id=?").get(agentId)).toBeNull();
			const artifacts = db.query<{ source_path: string }, [string]>(
				"SELECT source_path FROM memory_artifacts WHERE agent_id=?",
			);
			const files = artifacts.all(agentId).map(({ source_path }) => join(daemon.workspace, source_path));
			expect(files).toHaveLength(2);
			expect(files.every((path) => existsSync(path))).toBe(true);
			const result = await request(daemon.origin, `/api/agents/${agentId}?purge=true`, {}, "DELETE");
			expect(result.status, JSON.stringify(result.body)).toBe(200);
			expect(artifacts.all(agentId)).toEqual([]);
			expect(files.filter((path) => existsSync(path))).toEqual([]);
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 90_000);

test("real ontology, compaction and cross-agent writers refuse a purged identity", async () => {
	const daemon = await personalDaemon();
	try {
		const target = "purged-writer";
		const peer = "peer-writer";
		for (const name of [target, peer])
			success(await request(daemon.origin, "/api/agents", {}, "POST", { name }), "create");
		success(await request(daemon.origin, `/api/agents/${target}?purge=true`, {}, "DELETE"), "purge");
		const operation = { operation: "create_entity", payload: { name: "Fence route fixture", entityType: "concept" } };
		const operations = [
			["/api/ontology/operations/apply", { ...operation, agent_id: target }],
			["/api/ontology/proposals", { ...operation, agent_id: target }],
			["/api/ontology/assertions/fixture/archive", { agent_id: target }],
			[
				"/api/hooks/compaction-complete",
				{ agentId: target, harness: "codex", sessionKey: "compaction-fixture", summary: "Compaction fence fixture" },
			],
			["/api/cross-agent/messages", { fromAgentId: target, toAgentId: peer, content: "Denied sender" }],
			["/api/cross-agent/messages", { fromAgentId: peer, toAgentId: target, content: "Denied receiver" }],
			["/api/cross-agent/presence", { agentId: target, harness: "codex", sessionKey: "presence-fixture" }],
			["/api/hooks/session-start", { agentId: target, harness: "codex", sessionKey: "presence-fixture" }],
			[
				"/api/hooks/user-prompt-submit",
				{ agentId: target, harness: "codex", sessionKey: "presence-fixture", userMessage: "Fence fixture" },
			],
			["/api/cross-agent/wake", { agentId: target, harness: "codex", sessionKey: "presence-fixture", waitMs: 0 }],
			["/api/cross-agent/wake/release", { agentId: target, sessionKey: "presence-fixture", messageIds: ["example"] }],
			[`/api/sessions/presence-fixture/renew?agent_id=${target}`, {}],
		] as const;
		const receipts = [];
		for (const [path, body] of operations) {
			const reply = await request(daemon.origin, path, {}, "POST", body);
			receipts.push([path, reply.status, record(reply.body).error]);
		}
		expect(receipts).toEqual(operations.map(([path]) => [path, 409, "agent_write_fenced"]));
		const db = new Database(join(daemon.workspace, "data", "signet.db"), { readonly: true });
		try {
			for (const table of ["entities", "ontology_proposals", "session_context_epochs"]) {
				expect(db.query(`SELECT 1 FROM ${table} WHERE agent_id=?`).get(target)).toBeNull();
			}
			expect(
				db.query("SELECT 1 FROM cross_agent_messages WHERE from_agent_id=?1 OR to_agent_id=?1").get(target),
			).toBeNull();
		} finally {
			db.close();
		}
		success(
			await request(daemon.origin, "/api/ontology/operations/apply", {}, "POST", { ...operation, agent_id: peer }),
			"peer ontology",
		);
		success(
			await request(daemon.origin, "/api/cross-agent/messages", {}, "POST", {
				fromAgentId: peer,
				broadcast: true,
				content: "Peer remains writable",
			}),
			"peer message",
		);
	} catch (error) {
		console.error(daemon.stderr.slice(-12000));
		throw error;
	} finally {
		await daemon.dispose();
	}
}, 90_000);
