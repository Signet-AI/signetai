import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import { ConnectorRegistry } from "../../../libs/sdk/src/node";
import { OrgDaemon, repo } from "./daemon";
import { Fixture, connector } from "./fixture";
import { deriveClaim } from "./graph";
import { record, request, text, until } from "./http";

const python = `import json,sys
from client import SignetClient
p=json.load(sys.stdin)
b=p['body']
c=SignetClient()
path=p['path']
if path.endswith('/session-start'): r=c.session_start(b['sessionKey'])
elif path.endswith('/user-prompt-submit'): r=c.user_prompt_submit(b['sessionKey'],b['userMessage'],last_assistant_message=b.get('lastAssistantMessage',''))
elif path.endswith('/stop'): r=c.stop(b['sessionKey'],b['lastAssistantMessage'])
elif path.endswith('/session-end'): r=c.session_end(b['sessionKey'],b['transcript'])
else: raise ValueError('Unsupported native fixture action')
if not isinstance(r,dict): raise RuntimeError('Native callback failed')
print(json.dumps(r))`;

for (const harness of ["opencode", "openclaw", "pi", "oh-my-pi", "hermes-agent"]) {
	test(`${harness} production client preserves ordered multi-turn evidence and recalls its supported derivation`, async () => {
		const daemon = await OrgDaemon.create();
		try {
			const fixture = await Fixture.createIdentity(daemon),
				user = fixture.user("alice");
			const issued = await connector(daemon, user.session, user.deviceId, user.agentId, harness);
			const env: NodeJS.ProcessEnv = {
				...daemon.env,
				SIGNET_API_KEY: issued.credential.bearer,
				PYTHONPATH: join(repo, "integrations/hermes-agent/connector/hermes-plugin"),
			};
			delete env.SIGNET_DAEMON_ENTRYPOINT;
			await new ConnectorRegistry({ env }).set(harness, { url: daemon.origin, agentId: user.agentId });
			const sessionKey = `native-${harness}`;
			const file = join(daemon.root, "native-transcript.txt");
			const base = { harness, agentId: user.agentId, sessionKey, runtimePath: "plugin" };
			const invoke = async (path: string, body: object, event?: string) => {
				const command =
					harness === "hermes-agent"
						? ["python", "-c", python]
						: [process.execPath, join(repo, "tests/integration/org-mode/hook-native-client.ts")];
				const child = Bun.spawn(command, {
					cwd: repo,
					env,
					stdin: new Blob([JSON.stringify({ harness, origin: daemon.origin, path, body, event })]),
					stdout: "pipe",
					stderr: "pipe",
				});
				const [stdout, stderr, code] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				assert.equal(code, 0, `${harness} ${path}: ${stderr}`);
				return record(JSON.parse(stdout));
			};
			await invoke("/api/hooks/session-start", base);
			const marker = `ultramarinebadger ${harness} preserves the copper lantern protocol.`;
			let transcript = "",
				previous = "";
			for (let turn = 1; turn <= 3; turn++) {
				const prompt = turn === 1 ? marker : `Continue ultramarinebadger stage ${turn}.`;
				await invoke("/api/hooks/user-prompt-submit", { ...base, userMessage: prompt, lastAssistantMessage: previous });
				previous = `Copper lantern reply ${turn}.`;
				transcript += `User: ${prompt}\nAssistant: Source-only lantern detail ${turn}.\nAssistant: ${previous}\n`;
				await writeFile(file, transcript);
				if (harness === "opencode" || harness === "openclaw") {
					const event = harness === "opencode" ? "session.idle" : "agent_end";
					const source = harness === "openclaw" ? { transcriptPath: file } : { transcript };
					const result = await invoke(
						"/api/hooks/session-end",
						{ ...base, ...source, ...(harness === "opencode" ? { reason: event } : {}) },
						event,
					);
					assert.equal(result.transcriptOffset, Buffer.byteLength(transcript));
				} else await invoke("/api/hooks/stop", { ...base, lastAssistantMessage: previous });
			}
			transcript += "Assistant: Final source-only copper lantern seal.\n";
			await writeFile(file, transcript);
			const result = await invoke("/api/hooks/session-end", {
				...base,
				...(harness === "openclaw" ? { transcriptPath: file } : { transcript }),
				...(harness === "hermes-agent"
					? {}
					: { reason: harness === "opencode" ? "session.deleted" : "session_shutdown" }),
			});
			assert.equal(result.transcriptOffset, Buffer.byteLength(transcript));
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
				`${harness} complete attributed final transcript`,
				60_000,
			);
			const other = fixture.user("bob");
			assert.equal(
				(
					await request(
						daemon.origin,
						`/api/sessions/${sessionKey}/transcript?agent_id=${other.agentId}`,
						other.session,
					)
				).status,
				404,
			);
			await deriveClaim(fixture, user.agentId, sessionKey, marker, "ultramarinebadger", marker, "transcript");
			const recalled = await invoke("/api/hooks/user-prompt-submit", {
				...base,
				sessionKey: `${sessionKey}-next`,
				userMessage: "What is the ultramarinebadger protocol?",
			});
			assert(
				text(recalled.dynamicContext).includes("copper lantern protocol"),
				`${harness} omitted its supported claim from actual prompt context`,
			);
		} finally {
			await daemon.dispose();
		}
	}, 180_000);
}
