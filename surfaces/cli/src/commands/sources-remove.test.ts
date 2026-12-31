import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addObsidianSource, loadSourcesConfig } from "@signet/core";
import { Command } from "commander";
import { createDaemonClient } from "../lib/daemon";
import { selectDaemon } from "../lib/organization-target";
import { registerSourcesCommands } from "./sources";

let dir = "";
let server: ReturnType<typeof Bun.serve> | undefined;
let reply: () => Response = () => new Response(null, { status: 500 });
let lines: string[] = [];
const saved = { url: process.env.SIGNET_DAEMON_URL, log: console.log, error: console.error, warn: console.warn };

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "signet-cli-source-remove-"));
	mkdirSync(join(dir, "vault"));
	server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => reply() });
	process.env.SIGNET_DAEMON_URL = `http://127.0.0.1:${server.port}`;
	lines = [];
	const capture = (...values: unknown[]) => {
		lines.push(values.map(String).join(" "));
	};
	console.log = capture;
	console.error = capture;
	console.warn = capture;
	process.exitCode = 0;
});

afterEach(() => {
	server?.stop(true);
	console.log = saved.log;
	console.error = saved.error;
	console.warn = saved.warn;
	if (saved.url === undefined) Reflect.deleteProperty(process.env, "SIGNET_DAEMON_URL");
	else process.env.SIGNET_DAEMON_URL = saved.url;
	process.exitCode = 0;
	rmSync(dir, { recursive: true, force: true });
});

async function run(...args: string[]): Promise<void> {
	const client = createDaemonClient(await selectDaemon({ path: dir }));
	const program = new Command();
	registerSourcesCommands(program, {
		agentsDir: dir,
		secretApiCall: client.secretApiCall,
		fetchDaemonResult: client.fetchDaemonResult,
	});
	await program.parseAsync(["sources", ...args], { from: "user" });
}

function source(): string {
	const added = addObsidianSource({ root: join(dir, "vault"), name: "Vault" }, dir);
	if (!added.ok) throw new Error(added.error);
	return added.source.id;
}

const removed = { id: "obsidian:x", kind: "obsidian", name: "Vault", root: "/vault" };

test.each([
	[
		"202 pending",
		() => Response.json({ source: removed, purged: 3, pending: true, removal: "pending" }, { status: 202 }),
	],
	[
		"200 cleanupPending",
		() => Response.json({ source: removed, purged: 3, cleanupPending: true, removal: "cleanup_pending" }),
	],
] as const)(
	"sources remove reports a %s removal as still in progress (#2330)",
	async (_name: string, answer: () => Response) => {
		reply = answer;
		const id = source();
		await run("remove", id);
		expect(lines.join("\n")).toContain("still in progress");
		expect(lines.join("\n")).not.toContain("✓ Removed source");
		expect(loadSourcesConfig(dir).sources).toHaveLength(1);
	},
);

test.each([409, 403, 404, 500])(
	"sources remove keeps local config when the running daemon answers %i (#2330)",
	async (status: number) => {
		reply = () => Response.json({ error: "Source operation is in progress" }, { status });
		const id = source();
		await run("remove", id);
		expect(loadSourcesConfig(dir).sources.map((entry) => entry.id)).toEqual([id]);
		expect(process.exitCode).toBe(1);
		expect(lines.join("\n")).not.toContain("Falling back");
	},
);

test("sources remove refuses and keeps local config when the daemon cannot be reached (#2553)", async () => {
	server?.stop(true);
	process.env.SIGNET_DAEMON_URL = "http://127.0.0.1:9";
	const id = source();
	await run("remove", id);
	expect(loadSourcesConfig(dir).sources.map((entry) => entry.id)).toEqual([id]);
	expect(process.exitCode).toBe(5);
	expect(lines.join("\n")).toContain("not reachable");
});

test("imports status --watch stops on the job state nested in the status response (#2411)", async () => {
	let polls = 0;
	reply = () => {
		polls += 1;
		return Response.json({ job: { id: "job", state: polls < 2 ? "running" : "completed" }, files: [] });
	};
	await run("imports", "status", "job", "--agent", "default", "--watch");
	expect(polls).toBeLessThan(5);
	expect(process.exitCode).toBe(0);
});
