import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { abortHookUploadWork } from "../../transcripts/capture/hook-uploads";
import { flushDeferredSessionEndWorkForTests, handleSessionEnd } from "./hooks";

test("a session end during shutdown leaves its capture for the next start", async () => {
	const directory = await mkdtemp(join(tmpdir(), "session-end-shutdown-"));
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = directory;
	try {
		await initTestDbAccessor(join(directory, "memory", "memories.db"), { agentsDir: directory });
		abortHookUploadWork();
		await handleSessionEnd(
			{
				author: { userId: null, credential: "local" },
				harness: "codex",
				agentId: "default",
				sessionKey: "ended-at-shutdown",
				reason: "session_shutdown",
				transcript: "User: is this kept?\nAssistant: yes",
			},
			[directory],
		);
		await flushDeferredSessionEndWorkForTests();
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT status,attempts,error FROM transcript_capture_jobs").all(),
			),
		).toEqual([{ status: "pending", attempts: 0, error: null }]);
	} finally {
		await closeDbAccessor();
		if (previous === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = previous;
		await rm(directory, { recursive: true, force: true });
	}
});
