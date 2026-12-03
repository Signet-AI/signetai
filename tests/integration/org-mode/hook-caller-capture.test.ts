import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import { Database } from "bun:sqlite";
import { ConnectorRegistry } from "../../../libs/sdk/src/node";
import { OrgDaemon, repo } from "./daemon";
import { isTempProject } from "../../../platform/daemon/src/sessions/noise";
import { Fixture, connector } from "./fixture";
import { deriveClaim } from "./graph";
import { record, request, text, until } from "./http";

for (const harness of ["claude-code", "codex", "kimi", "muse-code"]) {
	test(`${harness} CLI hooks capture org-target transcripts and recall them on the next prompt`, async () => {
		const daemon = await OrgDaemon.create();
		try {
			const fixture = await Fixture.createIdentity(daemon);
			const user = fixture.user("alice");
			const issued = await connector(daemon, user.session, user.deviceId, user.agentId, harness);
			const sessionKey = `caller-capture-${harness}`;
			const marker = `ceruleanotter ${harness} preserves the amber telescope protocol`;
			const transcriptPath = join(daemon.root, `${harness}.txt`);
			const project = repo;
			assert(
				!isTempProject(project),
				"The harness cwd must not be a temporary directory: sessions in temp projects are noise and are never projected",
			);
			let transcript = "";
			let lastAssistantMessage = "";
			await writeFile(transcriptPath, transcript);
			const env: NodeJS.ProcessEnv = { ...daemon.env, SIGNET_API_KEY: issued.credential.bearer };
			delete env.SIGNET_DAEMON_ENTRYPOINT;
			await new ConnectorRegistry({ env }).set(harness, { url: daemon.origin, agentId: user.agentId });
			const hook = async (
				name: string,
				prompt = "Start the caller capture proof",
				key = sessionKey,
				finalize = false,
			) => {
				const child = Bun.spawn(
					[process.execPath, join(repo, "surfaces/cli/src/cli.ts"), "hook", name, "-H", harness],
					{
						cwd: repo,
						env,
						stdin: new Blob([
							JSON.stringify({
								hook_event_name: finalize
									? undefined
									: name === "session-end"
										? ["codex", "muse-code"].includes(harness)
											? "Stop"
											: "SessionEnd"
										: name === "stop"
											? "Stop"
											: name === "user-prompt-submit"
												? "UserPromptSubmit"
												: name === "pre-compaction"
													? "PreCompact"
													: "SessionStart",
								...(finalize
									? { reason: "session_shutdown" }
									: harness === "claude-code" && name === "session-end"
										? { reason: "prompt_input_exit" }
										: {}),
								session_id: key,
								transcript_path: transcriptPath,
								cwd: project,
								prompt,
								user_message: prompt,
								...(key === sessionKey ? { last_assistant_message: lastAssistantMessage } : {}),
							}),
						]),
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [stdout, stderr, code] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				assert.equal(code, 0, `${harness} ${name}: ${stderr}`);
				assert(!/host_operation_local_only|Hook delivery failed|Hook execution failed/i.test(stderr), stderr);
				return stdout;
			};
			await hook("session-start");
			for (let turn = 1; turn <= 3; turn++) {
				const prompt = turn === 1 ? `${marker}.` : `Continue ceruleanotter telescope stage ${turn}.`;
				transcript += `User: ${prompt}\n`;
				await writeFile(transcriptPath, transcript);
				await hook("user-prompt-submit", prompt);
				const intermediate = `Source-only amber telescope stage ${turn} is complete.`;
				lastAssistantMessage = `The amber telescope protocol stage ${turn} is confirmed.`;
				transcript += `Assistant: ${intermediate}\nAssistant: ${lastAssistantMessage}\n`;
				await writeFile(transcriptPath, transcript);
				if (harness !== "kimi") {
					await hook(harness === "claude-code" ? "stop" : "session-end");
					await until(
						async () => {
							const response = await request(
								daemon.origin,
								`/api/sessions/${sessionKey}/transcript?agent_id=${user.agentId}`,
								user.session,
							);
							if (response.status !== 200 || text(record(response.body).content) !== transcript.trim()) return false;
							assert.equal(record(response.body).completedAt, null, "A native stop must keep the session open");
							return true;
						},
						`${harness} complete ordered turn ${turn}`,
						60_000,
					);
				}
			}
			transcript += "Assistant: Final source-only telescope seal.\n";
			lastAssistantMessage = "Final source-only telescope seal.";
			await writeFile(transcriptPath, transcript);
			if (harness === "claude-code") await hook("pre-compaction");
			if (!["codex", "muse-code"].includes(harness)) await hook("session-end");
			if (["codex", "muse-code"].includes(harness)) {
				await hook("session-end", "", sessionKey, true);
				const diagnostic = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
				try {
					const heads = diagnostic
						.query("SELECT closed FROM hook_transcript_heads WHERE agent_id = ? AND session_key = ?")
						.all(user.agentId, sessionKey);
					assert.equal(record(heads[0]).closed, 1, "A successful final CLI hook must durably close the A21 head");
				} finally {
					diagnostic.close();
				}
				await until(
					async () => {
						const response = await request(
							daemon.origin,
							`/api/sessions/${sessionKey}/transcript?agent_id=${user.agentId}`,
							user.session,
						);
						return response.status === 200 && typeof record(response.body).completedAt === "string";
					},
					"explicit final boundary after native turn stop",
					60_000,
				);
			}
			await until(
				async () => {
					const response = await request(
						daemon.origin,
						`/api/sessions/${sessionKey}/transcript?agent_id=${user.agentId}`,
						user.session,
					);
					if (response.status !== 200 || text(record(response.body).content) !== transcript.trim()) return false;
					assert.equal(record(response.body).agentId, user.agentId);
					assert.equal(record(response.body).sessionKey, sessionKey);
					assert.equal(record(response.body).speakerUserId, user.id);
					return typeof record(response.body).completedAt === "string";
				},
				`${harness} complete final evidence with exact scope and speaker`,
				60_000,
			);
			await deriveClaim(fixture, user.agentId, sessionKey, marker, "ceruleanotter", marker, "transcript");
			const other = await request(
				daemon.origin,
				`/api/sessions/${sessionKey}/transcript?agent_id=${encodeURIComponent(fixture.user("bob").agentId)}`,
				fixture.user("bob").session,
			);
			assert.equal(other.status, 404);
			await writeFile(transcriptPath, "");
			const recalled = await hook(
				"user-prompt-submit",
				"What is the ceruleanotter amber telescope protocol?",
				`${sessionKey}-next`,
			);
			assert(recalled.includes("amber telescope"), `${harness} next prompt omitted captured evidence: ${recalled}`);
		} finally {
			await daemon.dispose();
		}
	}, 180_000);
}
