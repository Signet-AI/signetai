import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Command } from "commander";
import type { DaemonFetchResult } from "../lib/daemon.js";
import { reportCommandError } from "./auth.js";
import {
	MIGRATION_VERIFY_REQUEST_TIMEOUT_MS,
	registerRepairMigrationVerifyCommand,
} from "./repair-migration-verify.js";
import { registerRepairQueueCommands } from "./repair-queue.js";

describe("signet repair migration-verify", () => {
	let previousExitCode: string | number | undefined;
	let lines: string[];
	let log: ReturnType<typeof spyOn>;

	beforeEach(() => {
		previousExitCode = process.exitCode;
		process.exitCode = 0;
		lines = [];
		log = spyOn(console, "log").mockImplementation((line: unknown) => {
			lines.push(String(line));
		});
	});

	afterEach(() => {
		log.mockRestore();
		process.exitCode = previousExitCode ?? 0;
	});

	async function run(response: DaemonFetchResult<unknown>, args: string[] = []) {
		const program = new Command();
		const repair = registerRepairQueueCommands(program, {
			baseUrl: "http://localhost:3850",
			apiCall: async () => {
				throw new Error("Unexpected queue call");
			},
		});
		const calls: { path: string; opts: RequestInit }[] = [];
		registerRepairMigrationVerifyCommand(repair, async (path, opts) => {
			calls.push({ path, opts });
			return response;
		});
		await program.parseAsync(["node", "test", "repair", "migration-verify", ...args]);
		return calls;
	}

	it("posts one bounded request to the repair route and exits 0 on pass", async () => {
		const calls = await run(
			{
				ok: true,
				data: {
					status: "pass",
					backup: "signet.db.bak-v175-1",
					outcome: { status: "completed" },
					migrationBackupPending: false,
					ftsStartupRecovery: "next_start",
				},
			},
			["--reason", "operator recovery"],
		);
		expect(calls).toEqual([
			{
				path: "/api/repair/migration-verify",
				opts: {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ reason: "operator recovery" }),
					timeout: MIGRATION_VERIFY_REQUEST_TIMEOUT_MS,
				},
			},
		]);
		expect(process.exitCode).toBe(0);
		expect(lines.join("\n")).toContain("signet.db.bak-v175-1 was pruned");
		expect(lines.join("\n")).toContain("Restart the daemon");
	});

	it("reports the remaining FTS block after a successful check", async () => {
		await run({
			ok: true,
			data: {
				status: "pass",
				outcome: { status: "completed" },
				migrationBackupPending: true,
				ftsStartupRecovery: "blocked",
			},
		});
		const printed = lines.join("\n");
		expect(process.exitCode).toBe(0);
		expect(printed).toContain("FTS startup recovery remains blocked");
		expect(printed).not.toContain("Restart the daemon");
	});

	it("exits 1 and says that the backups are kept when the check does not finish", async () => {
		await run({
			ok: false,
			reason: "http",
			status: 503,
			body: { status: "incomplete", outcome: { status: "unavailable" } },
		});
		expect(process.exitCode).toBe(1);
		expect(lines.join("\n")).toContain("rollback backups are kept");
	});

	it("names the kept backups and what to do about them", async () => {
		await run({
			ok: true,
			data: {
				status: "pass",
				backup: "signet.db.bak-v203-2",
				releasedBackups: [],
				keptBackups: ["signet.db.bak-v203-2", "signet.db.bak-v171-1"],
				outcome: { status: "completed" },
				migrationBackupPending: true,
			},
		});
		const printed = lines.join("\n");
		expect(process.exitCode).toBe(0);
		expect(printed).toContain("No rollback backup was deleted");
		expect(printed).toContain("Kept: signet.db.bak-v203-2, signet.db.bak-v171-1");
		expect(printed).toContain("to another disk");
		expect(printed).not.toContain("pruned");
	});

	it("warns against a start when a failed result could not be stored", async () => {
		const body = { status: "failed", resultStored: false, outcome: { status: "failed" } };
		await run({ ok: false, reason: "http", status: 422, body });
		expect(process.exitCode).toBe(1);
		expect(lines.join("\n")).toContain("Do not start the daemon");
	});

	it("exits 1 with the daemon's refusal when the checkpoint is not parked", async () => {
		await run({
			ok: false,
			reason: "http",
			status: 409,
			body: { error: "Migration verification is complete, not parked", outcome: { status: "refused" } },
		});
		expect(process.exitCode).toBe(1);
		expect(lines.join("\n")).toContain("not parked");
	});

	it("prints the raw response with --json", async () => {
		const body = { status: "failed", messages: ["row 1 missing from index"], outcome: { status: "failed" } };
		await run({ ok: false, reason: "http", status: 422, body }, ["--json"]);
		expect(JSON.parse(lines.join("\n"))).toEqual(body);
		expect(process.exitCode).toBe(1);
	});

	it("checks the database directly when the local daemon is offline", async () => {
		const program = new Command();
		const repair = registerRepairQueueCommands(program, {
			baseUrl: "http://localhost:3850",
			apiCall: async () => {
				throw new Error("Unexpected queue call");
			},
		});
		const notice = spyOn(console, "error").mockImplementation(() => {});
		const requests: unknown[] = [];
		registerRepairMigrationVerifyCommand(
			repair,
			async () => ({ ok: false, reason: "offline" }),
			async (request) => {
				requests.push(request);
				return {
					status: "pass",
					backup: "signet.db.bak-v175-1",
					ftsStartupRecovery: "next_start",
					outcome: { status: "completed" },
				};
			},
		);
		try {
			await program.parseAsync(["node", "test", "repair", "migration-verify", "--reason", "refused upgrade"]);
		} finally {
			notice.mockRestore();
		}
		expect(requests).toEqual([{ actor: "operator", reason: "refused upgrade" }]);
		expect(process.exitCode).toBe(0);
		expect(lines.join("\n")).toContain("Start the daemon");
	});

	it("prints an offline refusal as JSON and exits 1", async () => {
		const program = new Command();
		const repair = registerRepairQueueCommands(program, {
			baseUrl: "http://localhost:3850",
			apiCall: async () => {
				throw new Error("Unexpected queue call");
			},
		});
		const refusal = {
			success: false,
			error: "No migration rollback backup is awaiting verification",
			reason: "no_backup",
			outcome: {
				status: "refused",
				kind: "conflict",
				reason: "No migration rollback backup is awaiting verification",
			},
		};
		const notice = spyOn(console, "error").mockImplementation(() => {});
		registerRepairMigrationVerifyCommand(
			repair,
			async () => ({ ok: false, reason: "offline" }),
			async () => refusal,
		);
		try {
			await program.parseAsync(["node", "test", "repair", "migration-verify", "--json"]);
		} finally {
			notice.mockRestore();
		}
		expect(JSON.parse(lines.join("\n"))).toEqual(refusal);
		expect(process.exitCode).toBe(1);
	});

	it("reports exit 5 through the command error reporter when the daemon is offline", async () => {
		await run({ ok: false, reason: "offline" }).catch((error: unknown) => reportCommandError(error, true));
		expect(process.exitCode).toBe(5);
	});
});
