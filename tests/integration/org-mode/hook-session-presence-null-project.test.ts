import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { type Reply, record, request, success } from "./http";
import { presence, scene } from "./session-authorization";

test("project-bound keys cannot reach a project-less live session that has no stored row", async () => {
	await scene(async ({ daemon, alice, scoped }) => {
		const denied = (reply: Reply, label: string): void => {
			assert.equal(reply.status, 403, `${label}: ${JSON.stringify(reply.body)}`);
			assert.deepEqual(reply.body, { error: "project_not_permitted" }, label);
		};
		success(
			await request(daemon.origin, "/api/cross-agent/presence", alice.connector, "POST", {
				sessionKey: "presence-null",
				harness: "codex",
				agentId: alice.agentId,
			}),
			"owner registers a project-less presence",
		);
		await presence(daemon, scoped, alice.agentId, "presence-mine", "allowed");
		denied(
			await request(daemon.origin, "/api/cross-agent/messages", scoped, "POST", {
				fromSessionKey: "presence-null",
				fromAgentId: alice.agentId,
				toAgentId: alice.agentId,
				content: "SPOOF-AS-NULL",
			}),
			"send as the project-less session",
		);
		denied(
			await request(
				daemon.origin,
				`/api/cross-agent/messages?agent_id=${alice.agentId}&session_key=presence-null`,
				scoped,
			),
			"read the project-less session inbox",
		);
		denied(
			await request(
				daemon.origin,
				`/api/cross-agent/sessions/presence-mine/context?caller_session_key=presence-null&agent_id=${alice.agentId}`,
				scoped,
			),
			"inspect as the project-less session",
		);
		denied(
			await request(daemon.origin, "/api/cross-agent/presence", scoped, "POST", {
				sessionKey: "presence-null",
				harness: "codex",
				agentId: alice.agentId,
				project: "allowed",
			}),
			"claim the project-less session into the bound project",
		);
		denied(
			await request(
				daemon.origin,
				`/api/cross-agent/presence/presence-null?agent_id=${alice.agentId}`,
				scoped,
				"DELETE",
			),
			"delete the project-less presence",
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
		const kept = sessions.find((entry) => entry.sessionKey === "presence-null");
		assert(kept, "the project-less presence survives");
		assert.equal(kept.project, undefined, "the project-less presence was not retagged");
	});
}, 180_000);
