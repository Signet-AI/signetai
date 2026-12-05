import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { type Credential, request, success, text } from "./http";
import { hook, same, scene } from "./session-authorization";

test("transcript capture job status is hidden from principals that cannot read the session", async () => {
	await scene(async ({ daemon, alice, scoped }) => {
		const ended = success(
			await hook(daemon, alice.connector, alice.agentId, "session-end", {
				sessionKey: "x-auth-job",
				project: "atlas",
				cwd: "atlas",
				transcript: "User: JOB-SECRET\nAssistant: ok",
				reason: "session_shutdown",
			}),
			"atlas session end",
		);
		const jobId = text(ended.transcriptCaptureJobId);
		const status = (credential: Credential, id: string) =>
			request(daemon.origin, `/api/hooks/transcript-capture/${id}?agentId=${alice.agentId}`, credential);
		success(await status(alice.connector, jobId), "owner job status");
		const hidden = await status(scoped, jobId);
		const missing = await status(scoped, "tcj_00000000000000000000000000000000");
		assert.equal(hidden.status, 404, JSON.stringify(hidden.body));
		same(hidden, missing, "hidden job matches a missing job");
		await daemon.restart();
		success(await status(alice.connector, jobId), "owner job status after restart");
		same(await status(scoped, jobId), missing, "hidden job after restart");
	});
}, 180_000);
