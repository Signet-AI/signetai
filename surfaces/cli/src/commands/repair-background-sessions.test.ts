import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { Command } from "commander";
import { registerRepairBackgroundSessionsCommand } from "./repair-background-sessions.js";

let previousExitCode: string | number | undefined;
let log: ReturnType<typeof spyOn>;

beforeEach(() => {
	previousExitCode = process.exitCode;
	process.exitCode = 0;
	log = spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
	log.mockRestore();
	process.exitCode = previousExitCode ?? 0;
});

it.each([
	{ args: [], body: { dryRun: true }, success: true, exitCode: 0 },
	{ args: ["--apply", "--agent", "alice"], body: { dryRun: false, agentId: "alice" }, success: false, exitCode: 1 },
])("previews unless --apply is given: $args", async ({ args, body, success, exitCode }) => {
	const program = new Command();
	const calls: unknown[] = [];
	registerRepairBackgroundSessionsCommand(program.command("repair"), async (method, path, sent) => {
		calls.push([method, path, sent]);
		return { ok: true, data: { success, message: "3 remaining" } };
	});
	await program.parseAsync(["repair", "background-sessions", ...args], { from: "user" });
	expect(calls).toEqual([["POST", "/api/repair/background-sessions", body]]);
	expect(log).toHaveBeenCalledWith("3 remaining");
	expect(process.exitCode).toBe(exitCode);
});
