import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { record, request, success, text } from "./http";
import { hook, scene } from "./session-authorization";

test("project-bound keys write documents and new sessions into their bound project", async () => {
	await scene(async ({ daemon, alice, scoped }) => {
		const multi = {
			bearer: text(
				success(
					await request(daemon.origin, "/api/auth/connector-keys", alice.session, "POST", {
						harness: "codex",
						deviceId: alice.deviceId,
						agentId: alice.agentId,
						allowedProjects: ["allowed", "other"],
					}),
					"issue multi-project key",
				).secret,
			),
		};
		const document = (credential: typeof scoped, body: object) =>
			request(daemon.origin, "/api/documents", credential, "POST", {
				agentId: alice.agentId,
				source_type: "text",
				...body,
			});
		const created = await document(scoped, { content: "DOC-BOUND-DEFAULT" });
		assert.equal(created.status, 201, `document without a project: ${JSON.stringify(created.body)}`);
		const documentId = text(record(created.body).id);
		const owner = record(
			success(
				await request(daemon.origin, `/api/documents/${documentId}?agent_id=${alice.agentId}`, alice.session),
				"owner reads the document",
			),
		);
		assert.equal(owner.project, "allowed", "a project-bound document takes the bound project");
		const readBack = await request(daemon.origin, `/api/documents/${documentId}?agent_id=${alice.agentId}`, scoped);
		assert.equal(readBack.status, 200, `bound key reads its own document: ${JSON.stringify(readBack.body)}`);
		const conflicting = await document(scoped, { content: "DOC-BOUND-CONFLICT", project: "other" });
		assert.equal(conflicting.status, 403, `conflicting project: ${JSON.stringify(conflicting.body)}`);
		assert(JSON.stringify(conflicting.body).includes("project_not_permitted"));
		const ambiguous = await document(multi, { content: "DOC-MULTI-NONE" });
		assert.equal(ambiguous.status, 403, `multi-project key without a project: ${JSON.stringify(ambiguous.body)}`);
		assert.deepEqual(ambiguous.body, { error: "project is required for this credential" });
		const chosen = await document(multi, { content: "DOC-MULTI-OTHER", project: "other" });
		assert.equal(chosen.status, 201, `multi-project key with a project: ${JSON.stringify(chosen.body)}`);

		success(
			await hook(daemon, scoped, alice.agentId, "session-start", { sessionKey: "bound-new-session" }),
			"session-start without a project",
		);
		const listed = record(
			success(
				await request(
					daemon.origin,
					`/api/cross-agent/presence?agent_id=${alice.agentId}&include_self=true`,
					alice.session,
				),
				"owner lists presence",
			),
		);
		const sessions = Array.isArray(listed.sessions) ? listed.sessions.map(record) : [];
		assert.equal(
			sessions.find((entry) => entry.sessionKey === "bound-new-session")?.project,
			"allowed",
			"a new session from a project-bound key takes the bound project",
		);
		success(
			await hook(daemon, scoped, alice.agentId, "user-prompt-submit", {
				sessionKey: "bound-new-session",
				userMessage: "BOUND-SESSION-PROMPT",
			}),
			"the bound key keeps using its new session",
		);
		const refused = await hook(daemon, multi, alice.agentId, "session-start", { sessionKey: "multi-new-session" });
		assert.equal(refused.status, 403, `multi-project session without a project: ${JSON.stringify(refused.body)}`);
	});
}, 180_000);
