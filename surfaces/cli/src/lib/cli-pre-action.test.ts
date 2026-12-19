import "../../../../tests/support/connector-safety.js";
import { Command } from "commander";
import { describe, expect, it } from "bun:test";
import { registerCliPreAction } from "./cli-pre-action.js";

function makeProgram(commandName: string, calls: string[]): Command {
	const program = new Command().name("signet");
	registerCliPreAction(program, {
		agentsDir: process.cwd(),
		version: "test-version",
		recordCommandInvoked: (_agentsDir, name) => {
			calls.push(`record:${name}`);
		},
		flushCliTelemetry: async (_agentsDir, version) => {
			calls.push(`flush:${version}`);
		},
		ensureOpenClawPluginPackage: async (_agentsDir, options) => {
			calls.push(`sync:${options.silent}`);
			return undefined;
		},
	});
	program.command(commandName).action(() => {});
	return program;
}

describe("CLI preAction effects", () => {
	it("awaits durable async enqueue before flushing telemetry", async () => {
		const calls: string[] = [];
		let release: (() => void) | undefined;
		const enqueued = new Promise<void>((resolve) => {
			release = resolve;
		});
		const program = new Command().name("signet");
		registerCliPreAction(program, {
			agentsDir: process.cwd(),
			version: "test-version",
			recordCommandInvoked: async () => {
				calls.push("enqueue-start");
				await enqueued;
				calls.push("enqueue-durable");
			},
			flushCliTelemetry: async () => {
				calls.push("flush");
			},
			ensureOpenClawPluginPackage: async () => undefined,
		});
		program.command("status").action(() => {
			calls.push("action");
		});
		const parsed = program.parseAsync(["node", "signet", "status"]);
		await Promise.resolve();
		expect(calls).toEqual(["enqueue-start"]);
		release?.();
		await parsed;
		expect(calls).toEqual(["enqueue-start", "enqueue-durable", "flush", "action"]);
	});
	for (const commandName of ["status", "dashboard"]) {
		it(`records telemetry for ${commandName} without syncing the OpenClaw package`, async () => {
			const calls: string[] = [];
			const program = makeProgram(commandName, calls);
			await program.parseAsync(["node", "signet", commandName]);
			expect(calls).toEqual([`record:${commandName}`, "flush:test-version"]);
		});
	}

	it("keeps plugin synchronization enabled for other eligible commands", async () => {
		const calls: string[] = [];
		const program = makeProgram("remember", calls);
		await program.parseAsync(["node", "signet", "remember"]);
		expect(calls).toEqual(["record:remember", "flush:test-version", "sync:true"]);
	});
});
