import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isJsonObject, parseHookCommand } from "@signet/connector-base";
import { Command, type Option } from "commander";
import { registerHookCommands } from "./hook.js";

const { createHarnessConnector } = await import("../../../../platform/daemon/src/harness/install/registry.js");

const saved = { ...process.env };
let root = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "signet-hook-commands-"));
	mkdirSync(join(root, "workspace"), { recursive: true });
	writeFileSync(join(root, "workspace", "agent.yaml"), "name: test\n");
	writeFileSync(join(root, "workspace", "AGENTS.md"), "# agents\n");
	process.env.HOME = join(root, "home");
	process.env.XDG_CONFIG_HOME = join(root, "home", ".config");
	process.env.SIGNET_CODEX_DISABLE_NATIVE_PLUGIN = "1";
	process.env.SIGNET_HOOK_COMMAND = "/opt/signet/bin/signet";
	for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "KIMI_SHARE_DIR"]) delete process.env[key];
});

afterEach(() => {
	for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
	Object.assign(process.env, saved);
	rmSync(root, { recursive: true, force: true });
});

function jsonCommands(path: string): string[] {
	const out: string[] = [];
	const walk = (value: unknown): void => {
		if (Array.isArray(value)) value.forEach(walk);
		else if (isJsonObject(value)) {
			if (typeof value.command === "string") out.push(value.command);
			Object.values(value).forEach(walk);
		}
	};
	walk(JSON.parse(readFileSync(path, "utf-8")).hooks);
	return out;
}

function tomlCommands(path: string): string[] {
	return readFileSync(path, "utf-8")
		.split("\n")
		.flatMap((line) => {
			const value = /^command = '(.*)'$/.exec(line)?.[1];
			return value === undefined ? [] : [value];
		});
}

const HOOK_FILES: Readonly<Record<string, () => string[]>> = {
	"claude-code": () => jsonCommands(join(root, "home", ".claude", "settings.json")),
	codex: () => jsonCommands(join(root, "home", ".codex", "hooks.json")),
	kimi: () => tomlCommands(join(root, "home", ".kimi-code", "config.toml")),
	"muse-code": () => jsonCommands(join(root, "home", ".config", "muse", "settings.json")),
};

function hookProgram(): Command {
	const program = new Command();
	registerHookCommands(program, {
		AGENTS_DIR: root,
		fetchDaemonResult: async () => ({ ok: false, reason: "offline" }),
		readStaticIdentity: () => null,
	});
	const hook = program.commands.find((command) => command.name() === "hook");
	if (!hook) throw new Error("hook command missing");
	return hook;
}

function rejected(args: readonly string[], hook: Command): string | null {
	const [event, ...rest] = args;
	const command = hook.commands.find((candidate) => candidate.name() === event);
	if (!command) return `unknown hook ${event}`;
	const options: readonly Option[] = [...command.options, ...hook.options];
	for (let i = 0; i < rest.length; i++) {
		const token = rest[i] ?? "";
		const option = options.find((candidate) => candidate.short === token || candidate.long === token);
		if (!option) return `unknown option ${token} for ${event}`;
		if (option.required || option.optional) i++;
	}
	return null;
}

test.each(Object.keys(HOOK_FILES))("every %s hook command parses with the real CLI options", async (id) => {
	const connector = await createHarnessConnector(id);
	if (!connector) throw new Error(`missing ${id}`);
	await connector.install(join(root, "workspace"));
	const commands = HOOK_FILES[id]?.() ?? [];
	expect(commands.length).toBeGreaterThan(0);
	const hook = hookProgram();
	for (const command of commands) {
		const parsed = parseHookCommand(command);
		expect(parsed?.launcher.command).toBe("/opt/signet/bin/signet");
		expect(rejected(parsed?.args ?? [], hook)).toBeNull();
		expect(parsed?.args).not.toContain("--project");
	}
});

test.each([
	[{ success: true, memoryId: "0b7c" }, "✓ Summary saved\n  Memory ID: 0b7c"],
	[{ success: true, bypassed: true }, "Summary not saved: this session is bypassed"],
	[{ success: true, memoryId: null }, "Summary not saved: temporary sessions are not recorded"],
	[
		{ success: true, skipped: true, duplicateRuntimePath: true, claimedBy: "plugin" },
		"Summary not saved: the plugin runtime path handles this session",
	],
	[{ success: false, saved: false, outcome: { reason: "refused" } }, "Summary not saved: refused"],
	[{ success: true }, "Summary not saved: the daemon did not report a stored summary"],
])("compaction-complete reports what the daemon stored for %j", async (data, expected) => {
	const lines: string[] = [];
	const log = console.log;
	const exit = process.exit;
	process.exit = (() => {}) as typeof process.exit;
	console.log = (line: string) => lines.push(line);
	try {
		const program = new Command();
		registerHookCommands(program, {
			AGENTS_DIR: root,
			fetchDaemonResult: async <T>() => ({ ok: true as const, data: data as T }),
			readStaticIdentity: () => null,
		});
		await program.parseAsync(
			[
				"hook",
				"compaction-complete",
				"-H",
				"codex",
				"-s",
				"x",
				"--session-key",
				"k",
				"--project",
				root,
				"--agent-id",
				"a",
			],
			{ from: "user" },
		);
	} finally {
		console.log = log;
		process.exit = exit;
	}

	expect(Bun.stripANSI(lines.join("\n"))).toBe(expected);
});
