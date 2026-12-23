import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { readTurnContext } from "../../libs/sdk/src/hook-lifecycle";
import { NodeTransport, resolveTarget } from "../../libs/sdk/src/node";
import { hookLifecycleMappings } from "../../surfaces/cli/src/lib/hook-lifecycle";
import { BEFORE_TOOL, hosts } from "../support/hook-contract/hosts";
import { personalDaemon } from "./org-mode/conversion-support";
import type { OrgDaemon } from "./org-mode/daemon";
import { record, request, until } from "./org-mode/http";

interface Call {
	readonly path: string;
	readonly body: Record<string, unknown>;
	readonly response: unknown;
}

const replies: Readonly<Record<string, "whole turn" | "final message" | "none">> = {
	"claude-code": "whole turn",
	codex: "final message",
	"muse-code": "final message",
	kimi: "none",
	opencode: "whole turn",
	openclaw: "whole turn",
	pi: "whole turn",
	"oh-my-pi": "whole turn",
	"hermes-agent": "whole turn",
};
const originalEnv = { ...process.env };
let daemon: OrgDaemon;
let proxy: ReturnType<typeof Bun.serve>;
let calls: Call[] = [];

beforeAll(async () => {
	daemon = await personalDaemon();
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
				body: body ? record(JSON.parse(body)) : {},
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
}, 60_000);

function sent(path: string): readonly Call[] {
	return calls.filter((call) => call.path === `/api/hooks/${path}`);
}

test("every harness with a lifecycle has a host", () => {
	const lifecycle = Object.entries(hookLifecycleMappings).filter(([, contract]) => contract.turnContext.length > 0);
	expect(lifecycle.map(([harness]) => harness).sort()).toEqual(Object.keys(hosts).sort());
});

test.each(Object.keys(hosts))(
	"%s honors its hook contract against a local daemon",
	async (harness) => {
		const contract = hookLifecycleMappings[harness];
		const start = hosts[harness];
		if (!contract || !start) throw new Error(`Unknown harness ${harness}`);
		calls = [];
		const root = await mkdtemp(join(daemon.root, `${harness}-`));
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
			const reply = `Harbor ${number} has a lighthouse and ${number} piers.`;
			const context = await host.prompt(prompt);
			const clock = readTurnContext(sent("user-prompt-submit").at(-1)?.response).clockContext;
			expect(clock).toContain("Current date/time");
			expect(context).toContain(clock);
			await host.reply(reply);
			const stored = { "whole turn": `${BEFORE_TOOL} ${reply}`, "final message": reply, none: null }[
				replies[harness] ?? "none"
			];
			expected.push(`User: ${prompt}`, ...(stored ? [`Assistant: ${stored}`] : []));
		};

		await turn(1);
		await turn(2);
		if (contract.assistantTurns === "turn-end")
			await until(async () => String((await stored()).content).includes("Harbor 2"), "live reply", 20_000);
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

		if (contract.sessionExit) await until(async () => Boolean((await stored()).completedAt), "closed session", 30_000);
		else await until(async () => String((await stored()).content).includes("Harbor 3"), "last reply", 20_000);
		const turns = String((await stored()).content)
			.replaceAll(`${BEFORE_TOOL}\nAssistant: `, `${BEFORE_TOOL} `)
			.split(/\n(?=User:|Assistant:)/)
			.map((turn) => turn.replace(/\s+/g, " ").trim())
			.filter((turn) => /harbor (number )?\d/i.test(turn));
		expect(turns).toEqual(expected);
	},
	180_000,
);

test("a turn whose transcript file is gone leaves a remote session open for its real exit", async () => {
	calls = [];
	const sessionKey = "contract-missing-file";
	const target = await resolveTarget({
		flagUrl: proxy.url.origin,
		flagKey: "fixture-key",
		env: { HOME: daemon.root },
		keyring: { get: async () => ({ state: "unavailable" }), set: async () => ({ state: "unavailable" }) },
	});
	const transport = new NodeTransport(target, {
		env: { HOME: daemon.root },
		hookLifecycle: hookLifecycleMappings["claude-code"],
	});
	const body = { harness: "claude-code", sessionKey, runtimePath: "plugin" };
	const transcriptPath = join(daemon.root, "never-written.jsonl");
	const end = (nativeHookEvent: string, extra: object = {}): Promise<unknown> =>
		transport.request("POST", "/api/hooks/session-end", {
			body: { ...body, transcriptPath, ...extra },
			nativeHookEvent,
		});
	await transport.request("POST", "/api/hooks/user-prompt-submit", {
		body: { ...body, userMessage: "Name a harbor." },
	});
	await end("Stop", { lastAssistantMessage: "Harbor One." });
	await end("Stop");
	await end("SessionEnd");
	const [exit, ...more] = sent("session-end");
	expect(more).toEqual([]);
	expect(exit?.response).not.toHaveProperty("duplicateSessionEnd");
	const stored = async (): Promise<Record<string, unknown>> =>
		record((await request(daemon.origin, `/api/sessions/${sessionKey}/transcript?agent_id=default`)).body);
	await until(async () => Boolean((await stored()).completedAt), "closed session", 30_000);
	expect((await stored()).content).toBe("User: Name a harbor.\nAssistant: Harbor One.");
}, 60_000);
