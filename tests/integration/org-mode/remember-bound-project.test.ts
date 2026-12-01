import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { record, request, success, text } from "./http";
import { scene } from "./session-authorization";

test("project-bound keys remember into their bound project and read it back", async () => {
	await scene(async ({ daemon, alice, scoped }) => {
		const remember = (body: object) =>
			request(daemon.origin, "/api/memory/remember", scoped, "POST", {
				agentId: alice.agentId,
				type: "fact",
				...body,
			});
		const written = success(await remember({ content: "BOUND-PROJECT-DEFAULT" }), "remember without a project");
		const memoryId = text(written.id);
		const owner = record(
			success(
				await request(daemon.origin, `/api/memory/${memoryId}?agent_id=${alice.agentId}`, alice.session),
				"owner reads the row",
			),
		);
		assert.equal(owner.project, "allowed", "a project-bound write takes the bound project");
		const readBack = await request(daemon.origin, `/api/memory/${memoryId}?agent_id=${alice.agentId}`, scoped);
		assert.equal(readBack.status, 200, `bound key reads its own write: ${JSON.stringify(readBack.body)}`);
		assert(JSON.stringify(readBack.body).includes("BOUND-PROJECT-DEFAULT"));
		const conflicting = await remember({ content: "BOUND-PROJECT-CONFLICT", project: "other" });
		assert.equal(conflicting.status, 403, `conflicting project is refused: ${JSON.stringify(conflicting.body)}`);
		const explicit = success(
			await remember({ content: "BOUND-PROJECT-EXPLICIT", project: "allowed" }),
			"remember with the bound project",
		);
		const explicitRow = record(
			success(
				await request(daemon.origin, `/api/memory/${text(explicit.id)}?agent_id=${alice.agentId}`, alice.session),
				"owner reads the explicit row",
			),
		);
		assert.equal(explicitRow.project, "allowed");
	});
}, 180_000);
