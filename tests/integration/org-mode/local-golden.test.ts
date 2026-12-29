import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { personalDaemon, seedPersonalWorkspace } from "./conversion-support";
import { request } from "./http";

const golden = join(import.meta.dir, "golden", "local-mode.json");

function normalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(normalize);
	if (typeof value === "string")
		return value
			.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
			.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>")
			.replace(/\b[0-9a-f]{64}\b/g, "<hash>")
			.replace(/\b[a-z0-9]{16}\b/g, (token) => (/\d/.test(token) && /[a-z]/.test(token) ? "<token>" : token));
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !["latencyMs", "timings", "durationMs", "elapsedMs", "requestId", "contextHash"].includes(key))
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, inner]) => [key, normalize(inner)]),
	);
}

test("local mode stays unchanged by organization conversion support", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const capture: Record<string, unknown> = {};
		const probe = async (name: string, path: string, method = "GET", body?: object) => {
			const reply = await request(daemon.origin, path, {}, method, body);
			capture[name] = { status: reply.status, body: normalize(reply.body) };
		};
		await probe("session-start", "/api/hooks/session-start", "POST", {
			agentId: "default",
			sessionKey: "golden-session",
			harness: "claude-code",
		});
		await probe("memories", "/api/memories?limit=50");
		await probe("research", "/api/memories?limit=50&agent_id=research");
		await probe("whoami", "/api/auth/whoami");
		await probe("remember", "/api/memory/remember", "POST", { content: "Golden local write." });
		await probe("mcp-tools", "/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
		const tools = JSON.stringify(capture["mcp-tools"]).match(/"name":"[a-z_]+"/g) ?? [];
		const addedTools = new Set(['"name":"signet_agent_set_archived"', '"name":"signet_capture_retry_dead"']);
		const names = [...new Set(tools)].sort();
		expect(names.filter((name) => addedTools.has(name))).toEqual([...addedTools]);
		capture["mcp-tools"] = names.filter((name) => !addedTools.has(name));
		const actual = JSON.parse(JSON.stringify(capture));
		if (process.env.SIGNET_GOLDEN_WRITE === "1") await writeFile(golden, `${JSON.stringify(actual, null, "\t")}\n`);
		expect(existsSync(golden)).toBe(true);
		expect(actual).toEqual(JSON.parse(await readFile(golden, "utf8")));
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 300_000);
