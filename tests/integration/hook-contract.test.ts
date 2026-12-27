import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NodeTransport, resolveTarget } from "../../libs/sdk/src/node";
import { hookLifecycleMappings } from "../../surfaces/cli/src/lib/hook-lifecycle";
import { contracts } from "../support/hook-contract/contracts";
import { BEFORE_TOOL, hosts } from "../support/hook-contract/hosts";
import { personalDaemon } from "./org-mode/conversion-support";
import type { OrgDaemon } from "./org-mode/daemon";
import { graphOperation } from "./org-mode/graph";
import { id, record, request, until } from "./org-mode/http";

interface Call {
	readonly path: string;
	readonly body: Record<string, unknown>;
	readonly response: unknown;
}

const MEMORY = "Describe a harbor in detail by the number of its piers.";
const originalEnv = { ...process.env };
const keptProjects = process.platform === "linux" ? "/var/tmp" : tmpdir();
let projects = "";
let daemon: OrgDaemon;
let proxy: ReturnType<typeof Bun.serve>;
let calls: Call[] = [];

beforeAll(async () => {
	projects = await mkdtemp(join(keptProjects, "signet-contract-"));
	daemon = await personalDaemon(async ({ workspace }) => {
		const config = join(workspace, "agent.yaml");
		const yaml = await readFile(config, "utf8");
		await writeFile(config, yaml.replace("hooks:\n", "hooks:\n  sessionStart:\n    maxInjectTokens: 1\n"));
	});
	for (const agentId of ["default", "main"]) {
		const body = { agentId, content: MEMORY, hints: [MEMORY] };
		const saved = id((await request(daemon.origin, "/api/memory/remember", {}, "POST", body)).body);
		const entity = { name: "Harbor Number", entity_type: "project" };
		const evidence = [{ source_ref: `memory:${saved}`, quote: MEMORY }];
		await graphOperation({ daemon, admin: {} }, agentId, "create_entity", entity, evidence);
	}
	proxy = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 60,
		async fetch(incoming) {
			const url = new URL(incoming.url);
			const body = await incoming.text();
			const reply = await fetch(`${daemon.origin}${url.pathname}${url.search}`, {
				method: incoming.method,
				headers: incoming.headers,
				body: body || undefined,
			});
			const answer = await reply.text();
			const json = reply.headers.get("content-type")?.includes("json") === true;
			calls.push({
				path: url.pathname,
				body: incoming.headers.get("content-type")?.includes("json") && body ? record(JSON.parse(body)) : {},
				response: json && answer ? JSON.parse(answer) : null,
			});
			return new Response(answer, {
				status: reply.status,
				headers: { "content-type": json ? "application/json" : "" },
			});
		},
	});
	process.env.SIGNET_DAEMON_URL = proxy.url.origin;
	process.env.SIGNET_PATH = daemon.workspace;
	for (const key of ["SIGNET_AGENT_ID", "SIGNET_API_KEY", "SIGNET_BYPASS", "SIGNET_NO_HOOKS", "SIGNET_ENABLED"])
		Reflect.deleteProperty(process.env, key);
}, 120_000);

afterAll(async () => {
	for (const key of Object.keys(process.env)) if (!(key in originalEnv)) Reflect.deleteProperty(process.env, key);
	Object.assign(process.env, originalEnv);
	await proxy?.stop(true);
	await daemon?.dispose();
	if (projects) rmSync(projects, { recursive: true, force: true });
}, 60_000);

function sent(path: string): readonly Call[] {
	return calls.filter((call) => call.path === `/api/hooks/${path}`);
}

test("every harness with lifecycle events has a contract and a host", () => {
	const lifecycle = Object.entries(hookLifecycleMappings).filter(([, { events }]) => Object.keys(events).length > 0);
	expect(lifecycle.map(([harness]) => harness).sort()).toEqual(Object.keys(hosts).sort());
	expect(Object.keys(contracts).sort()).toEqual(Object.keys(hosts).sort());
});

test.each(Object.keys(hosts))(
	"%s honors its hook contract against a local daemon",
	async (harness) => {
		const contract = contracts[harness];
		const start = hosts[harness];
		if (!contract || !start) throw new Error(`Unknown harness ${harness}`);
		calls = [];
		const root = await mkdtemp(join(projects, `${harness}-`));
		const sessionKey = `contract-${harness}`;
		const host = await start({
			origin: proxy.url.origin,
			root,
			env: { ...daemon.env, SIGNET_DAEMON_ENTRYPOINT: undefined },
			sessionKey,
			ready: () => until(async () => calls.some((call) => call.path === "/health"), "plugin health check"),
		});
		const stored = async (): Promise<Record<string, unknown>> => {
			const reply = await request(daemon.origin, `/api/sessions/${sessionKey}/transcript?agent_id=${host.agentId}`);
			return reply.status === 200 ? record(reply.body) : {};
		};
		const expected: string[] = [];
		const turn = async (number: number): Promise<void> => {
			const prompt = `Please describe harbor number ${number} in detail.`;
			const long = number === 2 && contract.liveReply === "whole turn" ? " One more pier.".repeat(20_000) : "";
			const reply = `Harbor ${number} has a lighthouse and ${number} piers.${long}`;
			const context = await host.prompt(prompt);
			const response = record(sent("user-prompt-submit").at(-1)?.response);
			expect(response.clockContext).toContain("Current date/time");
			if (number === 1) expect(response.dynamicContext).toContain(MEMORY);
			for (const field of contract.turnContext) expect(context).toContain(String(response[field]).trim());
			await host.reply(reply);
			const stored = contract.storedReply === "whole turn" ? `${BEFORE_TOOL} ${reply}` : reply;
			expected.push(`User: ${prompt}`, ...(contract.storedReply ? [`Assistant: ${stored}`] : []));
		};

		await turn(1);
		await turn(2);
		if (contract.liveReply) {
			await until(async () => String((await stored()).content).includes("Harbor 2"), "live reply", 20_000);
			const whole = String((await stored()).content).split(BEFORE_TOOL).length === 3;
			expect(whole).toBe(contract.liveReply === "whole turn");
		}
		expect(await host.compact("The user asked about two harbors.")).toBeUndefined();
		await turn(3);
		await host.exit();

		expect(sent("pre-compaction")).toHaveLength(contract.preCompaction ? 1 : 0);
		await until(
			async () => sent("compaction-complete").length === (contract.compactionSummary ? 1 : 0),
			"compaction summary",
			5_000,
		);
		for (const call of sent("compaction-complete"))
			expect(call.body).toMatchObject({ sessionKey, summary: "The user asked about two harbors." });

		if (hookLifecycleMappings[harness]?.sessionExit)
			await until(async () => Boolean((await stored()).completedAt), "closed session", 30_000);
		else if (contract.liveReply)
			await until(async () => String((await stored()).content).includes("Harbor 3"), "last reply", 20_000);
		const turns = String((await stored()).content)
			.replaceAll(`${BEFORE_TOOL}\nAssistant: `, `${BEFORE_TOOL} `)
			.split(/\n(?=User:|Assistant:)/)
			.map((turn) => turn.replace(/\s+/g, " ").trim())
			.filter((turn) => /harbor (number )?\d/i.test(turn));
		expect(turns).toEqual(expected);
	},
	180_000,
);

describe("a turn end leaves the session open for its real exit", () => {
	const connect = async (remote: boolean, harness?: string): Promise<NodeTransport> => {
		const env = { HOME: await mkdtemp(join(daemon.root, "turn-end-")) };
		const target = await resolveTarget({
			flagUrl: proxy.url.origin,
			...(remote ? { flagKey: "fixture-key" } : {}),
			env,
			keyring: { get: async () => ({ state: "unavailable" }), set: async () => ({ state: "unavailable" }) },
		});
		return new NodeTransport(target, { env, hookLifecycle: harness ? hookLifecycleMappings[harness] : undefined });
	};
	const reply = "Harbor One.";
	const empty = join(mkdtempSync(join(tmpdir(), "turn-end-")), "empty.jsonl");
	writeFileSync(empty, "");
	afterAll(() => rmSync(dirname(empty), { recursive: true, force: true }));
	const missing = { transcriptPath: "/never/written.jsonl" };
	const old = { reason: "session.idle", transcript: `User: Name a harbor.\nAssistant: ${reply}` };

	test.each([
		{ name: "local, declared by the caller", remote: false, turn: { boundary: "turn" } },
		{ name: "local, with a transcript", remote: false, turn: { boundary: "turn", transcript: "User: hi" } },
		{ name: "remote, empty inline transcript", remote: true, turn: { boundary: "turn", transcript: "" } },
		{ name: "remote, blank inline transcript", remote: true, turn: { boundary: "turn", transcript: " \n" } },
		{ name: "remote, missing file", remote: true, turn: { boundary: "turn", ...missing } },
		{ name: "remote, empty file", remote: true, turn: { boundary: "turn", transcriptPath: empty } },
		{
			name: "local, left in the outbox by an older version",
			remote: false,
			harness: "opencode",
			replay: true,
			turn: old,
		},
		{
			name: "remote, left in the outbox with a missing file",
			remote: true,
			replay: true,
			turn: { boundary: "turn", ...missing },
		},
		{
			name: "remote, left in the outbox with no text",
			remote: true,
			replay: true,
			turn: { boundary: "turn", transcript: "" },
		},
	])(
		"$name",
		async ({ name, remote, harness, replay, turn }) => {
			calls = [];
			const sessionKey = `turn-end-${name.replace(/\W+/g, "-")}`;
			const transport = await connect(remote, harness);
			const body = { harness: harness ?? "claude-code", sessionKey, runtimePath: "plugin" };
			const end = async (extra: object): Promise<void> => {
				const request = {
					method: "POST",
					path: "/api/hooks/session-end",
					body: { ...body, ...turn, ...extra },
				} as const;
				if (!replay) await transport.request(request.method, request.path, { body: request.body });
				else {
					await transport.outbox.enqueue(request);
					expect(await transport.flush({ force: true })).toMatchObject({ pending: 0, sent: 1 });
				}
			};
			await transport.request("POST", "/api/hooks/user-prompt-submit", {
				body: { ...body, userMessage: "Name a harbor." },
			});
			await end({ lastAssistantMessage: reply });
			await end({});
			expect(sent("session-end")).toEqual([]);
			await transport.request("POST", "/api/hooks/session-end", { body: { ...body, reason: "session_shutdown" } });

			const [exit, ...more] = sent("session-end");
			expect(more).toEqual([]);
			expect(exit?.response).not.toHaveProperty("duplicateSessionEnd");
			const stored = async (): Promise<Record<string, unknown>> =>
				record((await request(daemon.origin, `/api/sessions/${sessionKey}/transcript?agent_id=default`)).body);
			await until(async () => Boolean((await stored()).completedAt), "closed session", 30_000);
			expect((await stored()).content).toBe(`User: Name a harbor.\nAssistant: ${reply}`);
		},
		60_000,
	);

	test("and a transcript that has to be uploaded is stored under the agent that sent it", async () => {
		const transport = await connect(false);
		const body = { harness: "claude-code", sessionKey: "upload-agent", agentId: "main", runtimePath: "plugin" };
		const transcript = `User: Name a harbor.\nAssistant: ${"Harbor One. ".repeat(360_000)}`;
		await transport.request("POST", "/api/hooks/session-end", { body: { ...body, transcript }, timeoutMs: 30_000 });
		await until(
			async () => (await request(daemon.origin, "/api/sessions/upload-agent/transcript?agent_id=main")).status === 200,
			"stored transcript",
			30_000,
		);
	}, 60_000);

	test("except a local turn of a harness with no exit event, which ends it as on main", async () => {
		calls = [];
		const transport = await connect(false, "muse-code");
		const body = { harness: "muse-code", sessionKey: "turn-end-no-exit", lastAssistantMessage: reply };
		await transport.request("POST", "/api/hooks/session-end", { body, nativeHookEvent: "Stop" });
		expect(calls.filter(({ path }) => path !== "/health").map(({ path }) => path)).toEqual(["/api/hooks/session-end"]);
		expect(sent("session-end")[0]?.body.lastAssistantMessage).toBe(reply);
	});
});
