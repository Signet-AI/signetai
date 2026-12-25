import { expect, test } from "bun:test";
import {
	claimantIdentity,
	convertWorkspace,
	describeLabeling,
	harnessRegistryKey,
	parseHarnessBindings,
	workspaceDaemonUrl,
} from "./organization-convert.js";

test("a harness bound to one agent keeps the registry key its runtime reads", () => {
	const bindings = parseHarnessBindings(["claude-code=research", "codex"]);
	expect(bindings.map((binding) => harnessRegistryKey(binding, bindings, binding.harness))).toEqual([
		"claude-code",
		"codex",
	]);
});

test("a harness bound to several agents keeps the default key plain and suffixes the others", () => {
	const bindings = parseHarnessBindings(["openclaw", "openclaw=research", "openclaw=ops"]);
	expect(bindings.map((binding) => harnessRegistryKey(binding, bindings, binding.harness))).toEqual([
		"openclaw",
		"openclaw.research",
		"openclaw.ops",
	]);
});

test("a non-interactive conversion suggests the host account as username and refuses one that breaks the rule", async () => {
	const lines: string[] = [];
	const print = (line: string) => lines.push(line);
	expect(
		await claimantIdentity({ nonInteractive: true, displayName: "Nicholai V" }, { USER: "Nicholai" }, print),
	).toEqual({ username: "nicholai", displayName: "Nicholai V", organizationName: "Nicholai V's Signet" });
	await expect(claimantIdentity({ nonInteractive: true, username: "nicholai v" }, {}, print)).rejects.toThrow(
		"Usernames can't contain spaces.",
	);
});

test("labeling progress names each agent and its state", () => {
	expect(
		describeLabeling({
			jobId: "job_1",
			phase: "labeling",
			status: "running",
			mode: "team",
			modeApplied: true,
			error: null,
			labeling: {
				done: false,
				pending: 1,
				failed: 1,
				complete: 1,
				agents: [
					{ agentId: "default", status: "complete", labeled: 30, error: null },
					{ agentId: "research", status: "running", labeled: 4, error: null },
					{ agentId: "scratch", status: "failed", labeled: 0, error: "disk full" },
				],
			},
		}),
	).toBe(
		[
			"Private labeling: 1 of 3 agents done. Nothing is visible to anyone else meanwhile, and invitations stay closed until it finishes.",
			"  default: done, 30 rows labeled",
			"  research: labeling, 4 rows labeled",
			"  scratch: failed (disk full), 0 rows labeled",
		].join("\n"),
	);
});

test("a conversion uses the address of the daemon it is connected to, and only for the chosen workspace", async () => {
	const host = { get: async <T>(): Promise<T> => JSON.parse('{"agentsDir":"/tmp/workspace-a","port":4871}') };
	expect(await workspaceDaemonUrl(host, "/tmp/workspace-a/")).toBe("http://127.0.0.1:4871");
	await expect(workspaceDaemonUrl(host, "/tmp/workspace-b")).rejects.toThrow("reaches /tmp/workspace-a");
});

test("status, revert and conversion send nothing else to a daemon of another workspace", async () => {
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			requests.push(`${request.method} ${new URL(request.url).pathname}`);
			return Response.json({ agentsDir: "/tmp/workspace-a", port: server.port });
		},
	});
	const port = process.env.SIGNET_PORT;
	process.env.SIGNET_PORT = String(server.port);
	try {
		for (const options of [{ status: true }, { revert: true }, { nonInteractive: true }])
			await expect(convertWorkspace({ ...options, path: "/tmp/signet-workspace-b" })).rejects.toThrow(
				"not /tmp/signet-workspace-b",
			);
		expect(requests).toEqual(["GET /health", "GET /health", "GET /health"]);
	} finally {
		if (port === undefined) Reflect.deleteProperty(process.env, "SIGNET_PORT");
		else process.env.SIGNET_PORT = port;
		await server.stop(true);
	}
});
