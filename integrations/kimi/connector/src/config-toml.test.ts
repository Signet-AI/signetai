import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	chmodSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configDirectory } from "@signet/core/private-state";
import { KimiConnector, buildKimiHookEntries, removeSignetKimiHookBlocks } from "./index.js";

class TempConnector extends KimiConnector {
	constructor(private home: string) {
		super();
	}
	protected override getKimiHome(): string {
		return join(this.home, ".kimi-code");
	}
}

let tempHome: string;
let kimiDir: string;
let configPath: string;
let mcpPath: string;
let previousSessionStartTimeout: string | undefined;
let previousFetchTimeout: string | undefined;
let previousPromptSubmitTimeout: string | undefined;
let previousDaemonUrl: string | undefined;
let previousApiKey: string | undefined;
let previousToken: string | undefined;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) {
		Reflect.deleteProperty(process.env, name);
		return;
	}
	process.env[name] = value;
}

beforeEach(() => {
	previousSessionStartTimeout = process.env.SIGNET_SESSION_START_TIMEOUT;
	previousFetchTimeout = process.env.SIGNET_FETCH_TIMEOUT;
	previousPromptSubmitTimeout = process.env.SIGNET_PROMPT_SUBMIT_TIMEOUT;
	previousDaemonUrl = process.env.SIGNET_DAEMON_URL;
	previousApiKey = process.env.SIGNET_API_KEY;
	previousToken = process.env.SIGNET_TOKEN;
	Reflect.deleteProperty(process.env, "SIGNET_SESSION_START_TIMEOUT");
	Reflect.deleteProperty(process.env, "SIGNET_FETCH_TIMEOUT");
	Reflect.deleteProperty(process.env, "SIGNET_PROMPT_SUBMIT_TIMEOUT");
	Reflect.deleteProperty(process.env, "SIGNET_DAEMON_URL");
	Reflect.deleteProperty(process.env, "SIGNET_API_KEY");
	Reflect.deleteProperty(process.env, "SIGNET_TOKEN");
	tempHome = join(tmpdir(), `signet-kimi-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	kimiDir = join(tempHome, ".kimi-code");
	configPath = join(kimiDir, "config.toml");
	mcpPath = join(kimiDir, "mcp.json");
	mkdirSync(kimiDir, { recursive: true });
});

afterEach(() => {
	restoreEnv("SIGNET_SESSION_START_TIMEOUT", previousSessionStartTimeout);
	restoreEnv("SIGNET_FETCH_TIMEOUT", previousFetchTimeout);
	restoreEnv("SIGNET_PROMPT_SUBMIT_TIMEOUT", previousPromptSubmitTimeout);
	restoreEnv("SIGNET_DAEMON_URL", previousDaemonUrl);
	restoreEnv("SIGNET_API_KEY", previousApiKey);
	restoreEnv("SIGNET_TOKEN", previousToken);
	rmSync(tempHome, { recursive: true, force: true });
});

function connector(): TempConnector {
	return new TempConnector(tempHome);
}

function readMcpJson(): Record<string, unknown> {
	return JSON.parse(readFileSync(mcpPath, "utf-8"));
}

describe("KimiConnector.install — config.toml hook registration", () => {
	test("warns on malformed TOML and retains the prior text-patching behavior", async () => {
		writeFileSync(configPath, "[broken");
		const result = await connector().install(tempHome);
		expect(result.success).toBe(true);
		expect(
			result.warnings?.some((warning) => warning.includes("could not parse") && warning.includes(configPath)),
		).toBe(true);
		const content = readFileSync(configPath, "utf-8");
		expect(content).toStartWith("[broken\n#");
		expect(content.match(/\[\[hooks\]\]/g)?.length).toBe(3);
		expect(readMcpJson().mcpServers).toBeDefined();
	});
	test("creates config.toml with three [[hooks]] entries when file does not exist", async () => {
		await connector().install(tempHome);

		expect(existsSync(configPath)).toBe(true);
		const content = readFileSync(configPath, "utf-8");
		expect(content.match(/\[\[hooks\]\]/g)?.length).toBe(3);
		expect(content).toContain("event = 'SessionStart'");
		expect(content).toContain("event = 'UserPromptSubmit'");
		expect(content).toContain("event = 'SessionEnd'");
		expect(content).toContain("command = 'signet hook session-start -H kimi --codex-json'");
		expect(content).toContain("command = 'signet hook user-prompt-submit -H kimi'");
		expect(content).toContain("command = 'signet hook session-end -H kimi'");
	});

	test("only uses allowed hook fields (event, command, timeout)", async () => {
		await connector().install(tempHome);

		const content = readFileSync(configPath, "utf-8");
		const blockLines = content
			.split("\n")
			.filter((line) => line.includes(" = "))
			.map((line) => line.split(" = ")[0].trim());
		for (const key of blockLines) {
			expect(["event", "command", "timeout"]).toContain(key);
		}
	});

	test("sets correct timeouts per event", async () => {
		await connector().install(tempHome);
		const content = readFileSync(configPath, "utf-8");

		const sessionStart = content.match(/event = 'SessionStart'\ncommand = [^\n]+\ntimeout = (\d+)/);
		const promptSubmit = content.match(/event = 'UserPromptSubmit'\ncommand = [^\n]+\ntimeout = (\d+)/);
		const sessionEnd = content.match(/event = 'SessionEnd'\ncommand = [^\n]+\ntimeout = (\d+)/);
		expect(sessionStart?.[1]).toBe("20");
		expect(promptSubmit?.[1]).toBe("7");
		expect(sessionEnd?.[1]).toBe("30");
	});

	test("idempotent: re-running install produces identical config.toml", async () => {
		await connector().install(tempHome);
		const first = readFileSync(configPath, "utf-8");

		await connector().install(tempHome);
		const second = readFileSync(configPath, "utf-8");

		expect(second).toBe(first);
		expect(second.match(/\[\[hooks\]\]/g)?.length).toBe(3);
	});

	test("preserves existing user config sections and user hooks", async () => {
		writeFileSync(
			configPath,
			[
				"model = 'kimi-k2.7'",
				"",
				"[[hooks]]",
				"event = 'PreToolUse'",
				"matcher = 'Bash'",
				"command = 'echo user-hook'",
				"timeout = 5",
				"",
			].join("\n"),
		);

		await connector().install(tempHome);

		const content = readFileSync(configPath, "utf-8");
		expect(content).toContain("model = 'kimi-k2.7'");
		expect(content).toContain("matcher = 'Bash'");
		expect(content).toContain("command = 'echo user-hook'");
		expect(content.match(/\[\[hooks\]\]/g)?.length).toBe(4);
	});

	test("preserves a TOML table following a managed hook block", async () => {
		writeFileSync(
			configPath,
			[
				"# Signet lifecycle hook (managed by signet)",
				"[[hooks]]",
				"event = 'SessionStart'",
				"command = 'signet hook session-start -H kimi'",
				"timeout = 20",
				"",
				"[providers]",
				"default = 'moonshot'",
				"",
				"[mcp.client]",
				"tool_call_timeout_ms = 45000",
				"",
			].join("\n"),
		);

		await connector().install(tempHome);

		const content = readFileSync(configPath, "utf-8");
		expect(content).toContain("[providers]\ndefault = 'moonshot'");
		expect(content).toContain("[mcp.client]\ntool_call_timeout_ms = 45000");
		expect(content.match(/\[\[hooks\]\]/g)?.length).toBe(3);
	});

	test("refreshes stale Signet hook commands without duplicating entries", async () => {
		writeFileSync(
			configPath,
			["[[hooks]]", "event = 'SessionStart'", "command = 'signet hook session-start -H kimi'", "timeout = 99", ""].join(
				"\n",
			),
		);

		await connector().install(tempHome);

		const content = readFileSync(configPath, "utf-8");
		expect(content.match(/\[\[hooks\]\]/g)?.length).toBe(3);
		expect(content).not.toContain("timeout = 99");
	});

	test("preserves third-party commands that only mention hook subcommands", async () => {
		writeFileSync(
			configPath,
			[
				"[[hooks]]",
				"event = 'SessionStart'",
				"command = 'python ./scripts/custom.py --note \" hook session-start \"'",
				"timeout = 7",
				"",
			].join("\n"),
		);

		await connector().install(tempHome);

		const content = readFileSync(configPath, "utf-8");
		expect(content).toContain("custom.py");
		expect(content.match(/\[\[hooks\]\]/g)?.length).toBe(4);
	});

	test("keeps remote target selection out of hook commands", async () => {
		process.env.SIGNET_DAEMON_URL = "http://192.168.0.60:3850";

		await connector().install(tempHome);

		const content = readFileSync(configPath, "utf-8");
		expect(content).toContain("signet hook session-start -H kimi");
		expect(content).toContain("signet hook user-prompt-submit -H kimi");
		expect(content).toContain("signet hook session-end -H kimi");
	});
});

describe("KimiConnector.install — mcp.json registration", () => {
	test("creates mcp.json with stdio signet server when file does not exist", async () => {
		await connector().install(tempHome);

		expect(existsSync(mcpPath)).toBe(true);
		const json = readMcpJson();
		expect(json.mcpServers).toEqual({ signet: { command: "signet", args: ["connector", "mcp", "kimi"] } });
	});

	test("registers the running native Signet binary as the MCP worker", async () => {
		const nativeBinary = join(tempHome, "signet");
		writeFileSync(nativeBinary, "");
		const originalExecPath = process.execPath;
		process.execPath = nativeBinary;
		try {
			await connector().install(tempHome);
		} finally {
			process.execPath = originalExecPath;
		}

		expect(readMcpJson().mcpServers).toEqual({
			signet: { command: nativeBinary, args: ["connector", "mcp", "kimi"] },
		});
	});

	test("merges signet server into existing mcp.json without clobbering other servers", async () => {
		writeFileSync(
			mcpPath,
			JSON.stringify({ mcpServers: { other: { command: "other-mcp", args: ["--flag"] } }, theme: "dark" }),
		);

		await connector().install(tempHome);

		const json = readMcpJson();
		expect(json.theme).toBe("dark");
		expect(json.mcpServers).toEqual({
			other: { command: "other-mcp", args: ["--flag"] },
			signet: { command: "signet", args: ["connector", "mcp", "kimi"] },
		});
	});

	test("idempotent: re-running install produces identical mcp.json", async () => {
		await connector().install(tempHome);
		const first = readFileSync(mcpPath, "utf-8");

		await connector().install(tempHome);

		expect(readFileSync(mcpPath, "utf-8")).toBe(first);
	});

	test("does not clobber an unparseable mcp.json", async () => {
		writeFileSync(mcpPath, "{ not valid json");

		const result = await connector().install(tempHome);

		expect(readFileSync(mcpPath, "utf-8")).toBe("{ not valid json");
		expect(result.success).toBe(false);
		expect(result.skipped).toEqual([{ step: "mcp", reason: `could not parse ${mcpPath}`, required: true }]);
	});
});

describe("KimiConnector.uninstall", () => {
	test("removes Signet hooks from config.toml but keeps user entries", async () => {
		writeFileSync(
			configPath,
			["[[hooks]]", "event = 'PreToolUse'", "command = 'echo user-hook'", "timeout = 5", ""].join("\n"),
		);
		const c = connector();
		await c.install(tempHome);

		await c.uninstall(tempHome);

		const content = readFileSync(configPath, "utf-8");
		expect(content).toContain("echo user-hook");
		expect(content).not.toContain("-H kimi");
		expect(content.match(/\[\[hooks\]\]/g)?.length).toBe(1);
	});

	test("removes signet MCP server but keeps other servers", async () => {
		writeFileSync(mcpPath, JSON.stringify({ mcpServers: { other: { command: "other-mcp" } } }));
		const c = connector();
		await c.install(tempHome);
		expect(readMcpJson().mcpServers).toHaveProperty("signet");

		await c.uninstall(tempHome);

		const json = readMcpJson();
		expect(json.mcpServers).toEqual({ other: { command: "other-mcp" } });
	});

	test("removes files Signet created and restores files it changed", async () => {
		writeFileSync(mcpPath, '{"mcpServers":{"other":{"command":"x"}}}');
		const c = connector();
		await c.install(tempHome);

		await c.uninstall(tempHome);

		expect(readFileSync(mcpPath, "utf-8")).toBe('{"mcpServers":{"other":{"command":"x"}}}');
		expect(existsSync(configPath)).toBe(false);
	});

	test("drops empty mcpServers object from a legacy install without a ledger", async () => {
		writeFileSync(mcpPath, '{"mcpServers":{"signet":{"command":"signet-mcp"}}}');

		await connector().uninstall(tempHome);

		expect(readMcpJson()).toEqual({});
	});

	test("is idempotent on repeated uninstall", async () => {
		writeFileSync(configPath, "model = 'k'\n");
		const c = connector();
		await c.install(tempHome);
		await c.uninstall(tempHome);
		const configAfter = readFileSync(configPath, "utf-8");

		await c.uninstall(tempHome);

		expect(readFileSync(configPath, "utf-8")).toBe(configAfter);
		expect(existsSync(mcpPath)).toBe(false);
	});
});

describe("KimiConnector.isInstalled", () => {
	test("returns true after install and false after uninstall", async () => {
		const c = connector();
		expect(c.isInstalled()).toBe(false);

		await c.install(tempHome);
		expect(c.isInstalled()).toBe(true);

		await c.uninstall(tempHome);
		expect(c.isInstalled()).toBe(false);
	});
});

describe("buildKimiHookEntries", () => {
	test("builds the three lifecycle entries in the formats Kimi Code reads", () => {
		const entries = buildKimiHookEntries(["signet"]);
		expect(entries.map((e) => e.event)).toEqual(["SessionStart", "UserPromptSubmit", "SessionEnd"]);
		expect(entries[0]?.command).toBe("signet hook session-start -H kimi --codex-json");
		expect(entries[1]?.command).toBe("signet hook user-prompt-submit -H kimi");
		expect(entries[2]?.command).toBe("signet hook session-end -H kimi");
	});

	test("honors SIGNET_SESSION_START_TIMEOUT and SIGNET_PROMPT_SUBMIT_TIMEOUT", () => {
		process.env.SIGNET_SESSION_START_TIMEOUT = "18000";
		process.env.SIGNET_PROMPT_SUBMIT_TIMEOUT = "9000";

		const entries = buildKimiHookEntries(["signet"]);

		expect(entries[0]?.timeout).toBe(23);
		expect(entries[1]?.timeout).toBe(11);
		expect(entries[2]?.timeout).toBe(30);
	});
});

describe("removeSignetKimiHookBlocks", () => {
	test("returns content unchanged when no signet hooks exist", () => {
		const content = "model = 'kimi-k2.7'\n\n[[hooks]]\nevent = 'PreToolUse'\ncommand = 'echo hi'\n";
		expect(removeSignetKimiHookBlocks(content)).toBe(content);
	});

	test("removes signet blocks with remote env prefixes and marker comments", () => {
		const content = [
			"model = 'kimi-k2.7'",
			"",
			"# Signet lifecycle hook (managed by signet)",
			"[[hooks]]",
			"event = 'SessionStart'",
			`command = "SIGNET_DAEMON_URL='http://10.0.0.2:3850' signet hook session-start -H kimi"`,
			"timeout = 20",
			"",
			"[[hooks]]",
			"event = 'UserPromptSubmit'",
			"command = 'echo keep-me'",
			"",
		].join("\n");

		const cleaned = removeSignetKimiHookBlocks(content);

		expect(cleaned).not.toContain("-H kimi");
		expect(cleaned).not.toContain("Signet lifecycle hook");
		expect(cleaned).toContain("model = 'kimi-k2.7'");
		expect(cleaned).toContain("echo keep-me");
	});
});

test("removes hooks around 100,000 blank lines and comments in linear time", () => {
	const mine = `${"\n".repeat(100_000)}${"# mine\n".repeat(100_000)}[[hooks]]\ncommand = 'echo mine'\n${"\n".repeat(100_000)}`;
	const ours = "[[hooks]]\ncommand = 'signet hook session-end -H kimi'\n";
	const started = performance.now();
	expect(removeSignetKimiHookBlocks(`${ours}${mine}`) === mine).toBe(true);
	expect(performance.now() - started).toBeLessThan(2_000);
});

describe("KimiConnector hooks in a config the person edited", () => {
	const MINE = "model = 'k'  \n\n\n\n# my notes\n[mcp]\nx = 1\n";
	const inside = (lines: string) => (text: string) => text.replace("event = 'SessionEnd'\n", `$&${lines}`);
	const EDITS: readonly (readonly [string, (text: string) => string, string | null])[] = [
		["plain", (text) => `y = 2\n${text}`, `y = 2\n${MINE}`],
		["a comment inside", inside("# why\n\n"), `${MINE}# why\n\n`],
		["a multi-line array inside", inside('args = [\n  ["mine"],\n]\n'), null],
		["an extra key", inside("matcher = 'mine'\n"), null],
		["a table after", (text) => `${text}[mine]\ny = 2\n`, `${MINE}[mine]\ny = 2\n`],
		["no final newline", (text) => text.trimEnd(), MINE],
	];
	const cases = ["\n", "\r\n"].flatMap((eol) =>
		[true, false].flatMap((recorded) =>
			EDITS.flatMap(([name, edit, left]) =>
				[true, false].map((reconnect) => [eol, name, recorded, reconnect, edit, left] as const),
			),
		),
	);

	test.each(cases)(
		"line ending %j, %s, recorded=%p, reconnect=%p",
		async (eol, _name, recorded, reconnect, edit, left) => {
			const kimi = connector();
			writeFileSync(configPath, MINE);
			await kimi.install(tempHome);
			const edited = edit(readFileSync(configPath, "utf-8")).replaceAll("\n", eol);
			writeFileSync(configPath, edited);
			Bun.TOML.parse(edited);
			rmSync(mcpPath);
			if (!recorded) rmSync(join(configDirectory(), "connector-installs"), { recursive: true });
			expect(kimi.isInstalled()).toBe(true);

			if (left === null) {
				await expect(kimi.install(tempHome)).rejects.toThrow(/config\.toml.*signet hook session-end -H kimi/);
				await expect(kimi.uninstall(tempHome)).rejects.toThrow(configPath);
				expect(readFileSync(configPath, "utf-8")).toBe(edited);
				return;
			}
			const mine = left.replaceAll("\n", eol);
			if (reconnect) {
				await kimi.install(tempHome);
				const connected = readFileSync(configPath, "utf-8");
				expect(connected.startsWith(mine)).toBe(true);
				expect(connected.match(/^\[\[hooks\]\]/gm)).toHaveLength(3);
			}
			for (let i = 0; i < 2; i++) {
				await kimi.uninstall(tempHome);
				expect(readFileSync(configPath, "utf-8")).toBe(mine);
			}
		},
	);
});

describe("KimiConnector with configs Kimi 1.52 writes", () => {
	const DEFAULTS =
		'default_model = ""\nhooks = []\ntelemetry = true\n\n[models]\n\n[mcp.client]\ntool_call_timeout_ms = 60000\n';
	const hooks = (): unknown => Reflect.get(Bun.TOML.parse(readFileSync(configPath, "utf-8")), "hooks");
	const savedByKimi = (): string =>
		buildKimiHookEntries(["signet"])
			.map(
				(hook) =>
					`\n[[hooks]]\nevent = "${hook.event}"\ncommand = "${hook.command}"\nmatcher = ""\ntimeout = ${hook.timeout}\n`,
			)
			.join("");

	test("connects over the empty hooks list of a new config and gives it back", async () => {
		writeFileSync(configPath, DEFAULTS);
		await connector().install(tempHome);
		expect(hooks()).toEqual(buildKimiHookEntries(["signet"]));
		await connector().uninstall(tempHome);
		expect(readFileSync(configPath, "utf-8")).toBe(DEFAULTS);
	});

	test("reconnects and disconnects after Kimi saved the config with Signet's hooks in it", async () => {
		const settings = DEFAULTS.replace("hooks = []\n", "");
		writeFileSync(configPath, DEFAULTS);
		await connector().install(tempHome);
		writeFileSync(configPath, `${settings}${savedByKimi()}`);
		await connector().install(tempHome);
		expect(hooks()).toEqual(buildKimiHookEntries(["signet"]));
		writeFileSync(configPath, `${settings}${savedByKimi()}`);
		await connector().uninstall(tempHome);
		expect(Bun.TOML.parse(readFileSync(configPath, "utf-8"))).toEqual(Bun.TOML.parse(settings));
	});

	const HOOK = "[[hooks]]\ncommand = 'signet hook session-end -H kimi'\n";
	test.each([
		["hook lines inside a string", `notes = """\n${HOOK}[example]\n"""\n`],
		[
			"hook lines inside a string beside a 64-bit number",
			`n = 1234567890123456789\nnotes = """\n${HOOK}[example]\n"""\n`,
		],
		["a table under a Signet hook", `${HOOK}[hooks.options]\nmine = 1\n`],
		["hooks that is not a list of tables", "hooks = 'mine'\n"],
	])("refuses and changes nothing: %s", async (_name, config) => {
		writeFileSync(configPath, config);
		await expect(connector().install(tempHome)).rejects.toThrow(configPath);
		expect(readFileSync(configPath, "utf-8")).toBe(config);
	});
});

function linkWorkspace(name = "workspace"): string {
	const path = join(tempHome, name);
	for (const dir of ["skills/alpha", "memory", ".secrets", ".git"]) mkdirSync(join(path, dir), { recursive: true });
	writeFileSync(join(path, "agent.yaml"), "name: test\n");
	writeFileSync(join(path, "AGENTS.md"), "# agents\n");
	return path;
}

function gone(path: string): boolean {
	return lstatSync(path, { throwIfNoEntry: false }) === undefined;
}

describe("KimiConnector workspace links", () => {
	test("links the workspace skills directory and removes it on uninstall", async () => {
		const ws = linkWorkspace();
		await connector().install(ws);

		expect(readdirSync(kimiDir).filter((name) => lstatSync(join(kimiDir, name)).isSymbolicLink())).toEqual(["skills"]);
		expect(readlinkSync(join(kimiDir, "skills"))).toBe(join(ws, "skills"));

		await connector().uninstall(ws);

		expect(gone(join(kimiDir, "skills"))).toBe(true);
	});

	test("links each skill, including linked skills, into an existing skills directory", async () => {
		const ws = linkWorkspace();
		const vendor = join(tempHome, "vendor", "beta");
		mkdirSync(vendor, { recursive: true });
		writeFileSync(join(vendor, "SKILL.md"), "# beta\n");
		symlinkSync(vendor, join(ws, "skills", "beta"));
		mkdirSync(join(kimiDir, "skills", "mine"), { recursive: true });

		await connector().install(ws);

		expect(readlinkSync(join(kimiDir, "skills", "alpha"))).toBe(join(ws, "skills", "alpha"));
		expect(readlinkSync(join(kimiDir, "skills", "beta"))).toBe(join(ws, "skills", "beta"));
		expect(existsSync(join(kimiDir, "skills", "beta", "SKILL.md"))).toBe(true);

		await connector().uninstall(ws);

		expect(gone(join(kimiDir, "skills", "alpha"))).toBe(true);
		expect(gone(join(kimiDir, "skills", "beta"))).toBe(true);
		expect(lstatSync(join(kimiDir, "skills", "mine")).isDirectory()).toBe(true);
	});

	test("removes workspace directory links from earlier installs and keeps everything else", async () => {
		const ws = linkWorkspace();
		const other = join(tempHome, "other");
		mkdirSync(other);
		for (const name of ["memory", ".secrets", ".git", "skills", "AGENTS.md"])
			symlinkSync(join(ws, name), join(kimiDir, name));
		symlinkSync(other, join(kimiDir, "notes"));

		await connector().install(ws);

		for (const name of ["memory", ".secrets", ".git"]) expect(gone(join(kimiDir, name))).toBe(true);
		expect(readlinkSync(join(kimiDir, "skills"))).toBe(join(ws, "skills"));
		expect(readlinkSync(join(kimiDir, "AGENTS.md"))).toBe(join(ws, "AGENTS.md"));
		expect(readlinkSync(join(kimiDir, "notes"))).toBe(other);
	});

	test.each([false, true])(
		"reconnecting to another workspace switches the skill links; existing dir=%p",
		async (real) => {
			const first = linkWorkspace();
			const second = linkWorkspace("second");
			if (real) mkdirSync(join(kimiDir, "skills"));
			await connector().install(first);

			await connector().install(second);

			expect(readlinkSync(real ? join(kimiDir, "skills", "alpha") : join(kimiDir, "skills"))).toBe(
				real ? join(second, "skills", "alpha") : join(second, "skills"),
			);
		},
	);

	test("cleans a Kimi home that is itself a symlink", async () => {
		const ws = linkWorkspace();
		const real = join(tempHome, "real-home");
		rmSync(kimiDir, { recursive: true, force: true });
		mkdirSync(real);
		symlinkSync(real, kimiDir);
		symlinkSync(join(ws, "memory"), join(real, "memory"));

		await connector().install(ws);

		expect(gone(join(real, "memory"))).toBe(true);
	});

	test.skipIf(process.getuid?.() === 0)("uninstall succeeds when the skills directory is unreadable", async () => {
		const ws = linkWorkspace();
		mkdirSync(join(kimiDir, "skills"));
		await connector().install(ws);
		chmodSync(join(kimiDir, "skills"), 0o000);
		try {
			await connector().uninstall(ws);
		} finally {
			chmodSync(join(kimiDir, "skills"), 0o755);
		}
		expect(lstatSync(join(kimiDir, "skills")).isDirectory()).toBe(true);
	});
});
