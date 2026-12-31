import "../../../../tests/support/connector-safety.js";
import { afterAll, expect, spyOn, test } from "bun:test";
import { Command } from "commander";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDaemonClient } from "../lib/daemon.js";
import { SignetError } from "../../../../libs/sdk/src/index.js";
import { cliSelection, registerOrganizationTarget } from "../lib/organization-target.js";
import { exportOrganizationData } from "./organization-export.js";

const directory = mkdtempSync(join(tmpdir(), "org-export-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const memory = '{"kind":"memories","id":"memory-1"}\n';
const complete = (memories: number) =>
	`${JSON.stringify({ kind: "complete", counts: { memories, session_transcripts: 0, memory_artifacts: 0 } })}\n`;

async function run(body: string): Promise<{ readonly reason?: unknown; readonly files: Record<string, string> }> {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) =>
			new URL(request.url).pathname === "/api/org/export"
				? new Response(body, { headers: { "content-type": "application/x-ndjson" } })
				: Response.json({ mode: "team", authenticated: true, user: { id: "usr_alice" } }),
	});
	const output = join(mkdtempSync(join(directory, "run-")), "export.ndjson");
	const log = spyOn(console, "log").mockImplementation(() => {});
	const program = new Command().option("--json");
	registerOrganizationTarget(program, { env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" } });
	let reason: unknown;
	program.command("export").action(async () => {
		try {
			await exportOrganizationData(createDaemonClient(cliSelection()).fetchDaemonStream, { output });
		} catch (error) {
			reason = error instanceof SignetError ? error.code : error;
		}
	});
	try {
		await program.parseAsync(["export"], { from: "user" });
	} finally {
		log.mockRestore();
		await server.stop(true);
		registerOrganizationTarget(new Command());
	}
	const folder = join(output, "..");
	return {
		reason,
		files: Object.fromEntries(readdirSync(folder).map((name) => [name, readFileSync(join(folder, name), "utf8")])),
	};
}

test.each([
	["ends without a completion line", memory, "export_truncated"],
	["is empty", "", "export_truncated"],
	["lost a record", memory + complete(2), "export_truncated"],
	["ends with an error line", `${memory}{"kind":"error","reason":"export_timeout"}\n`, "export_timeout"],
	["continues after its completion line", complete(0) + memory, "invalid_export"],
])("an export that %s publishes no file", async (_name, body, reason) => {
	expect(await run(body)).toEqual({ reason, files: {} });
});

test("a complete export is published with its completion line", async () => {
	const body = memory + complete(1);
	expect(await run(body)).toEqual({ reason: undefined, files: { "export.ndjson": body } });
});
