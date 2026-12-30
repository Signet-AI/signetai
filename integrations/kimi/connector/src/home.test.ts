import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectHarness, disconnectHarness } from "@signet/connector-base";
import { KimiConnector } from "./index.js";

const ENV = ["HOME", "USERPROFILE", "APPDATA", "KIMI_SHARE_DIR", "KIMI_CODE_HOME", "SIGNET_DAEMON_URL"] as const;
const previous = ENV.map((name) => [name, process.env[name]] as const);
let home = "";
let workspace = "";
let code = "";
let legacy = "";

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "signet-kimi-home-"));
	workspace = join(home, "workspace");
	code = join(home, ".kimi-code");
	legacy = join(home, ".kimi");
	mkdirSync(join(workspace, "skills"), { recursive: true });
	for (const name of ENV) Reflect.deleteProperty(process.env, name);
	Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: join(home, "appdata") });
});

afterEach(() => {
	for (const [name, value] of previous) {
		if (value === undefined) Reflect.deleteProperty(process.env, name);
		else process.env[name] = value;
	}
	rmSync(home, { recursive: true, force: true });
});

const connect = (path = workspace) => connectHarness(new KimiConnector(), path);
const disconnect = (path = workspace) => disconnectHarness(new KimiConnector(), path);
const hooked = (dir: string) =>
	existsSync(join(dir, "config.toml")) && readFileSync(join(dir, "config.toml"), "utf-8").includes("-H kimi");
const owner = (dir: string) => new KimiConnector(dir).openLedger().workspace;
const snapshot = () =>
	[code, legacy].map((dir) =>
		["config.toml", "mcp.json"].map((file) =>
			existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf-8") : null,
		),
	);
const failure = (run: Promise<unknown>) =>
	run.then(
		() => "",
		(error: Error) => error.message,
	);

async function connectIn(variable: "KIMI_CODE_HOME" | "KIMI_SHARE_DIR", dir: string, path = workspace) {
	process.env[variable] = dir;
	try {
		await connect(path);
	} finally {
		Reflect.deleteProperty(process.env, variable);
	}
}

function otherWorkspace(): string {
	const other = join(home, "other-workspace");
	mkdirSync(join(other, "skills"), { recursive: true });
	return other;
}

async function seed(holds: readonly string[], legacyWorkspace = workspace) {
	mkdirSync(code, { recursive: true });
	mkdirSync(legacy, { recursive: true });
	if (holds.includes(".kimi-code")) await connectIn("KIMI_CODE_HOME", code);
	if (holds.includes(".kimi")) await connectIn("KIMI_SHARE_DIR", legacy, legacyWorkspace);
}

describe("Kimi home selection", () => {
	test("installs into ~/.kimi-code when neither home exists", async () => {
		await connect();

		expect(hooked(code)).toBe(true);
		expect(existsSync(legacy)).toBe(false);
	});

	test.each([".kimi", ".kimi-code"])("uses %s when it is the only home", async (name) => {
		mkdirSync(join(home, name));

		await connect();

		expect(hooked(join(home, name))).toBe(true);
		expect(existsSync(join(home, name === ".kimi" ? ".kimi-code" : ".kimi"))).toBe(false);
	});

	test.each([
		["KIMI_SHARE_DIR", "KIMI_CODE_HOME"],
		["KIMI_CODE_HOME", undefined],
	])("follows %s over the default homes", async (variable, other) => {
		const chosen = join(home, "chosen");
		process.env[variable] = chosen;
		if (other) process.env[other] = join(home, "other");

		await connect();

		expect(hooked(chosen)).toBe(true);
		expect(existsSync(code)).toBe(false);
	});

	test.each([
		["neither holds Signet", []],
		["both hold Signet", [".kimi-code", ".kimi"]],
	])("changes nothing without a choice when both homes exist and %s", async (_name, holds) => {
		await seed(holds);
		const before = snapshot();

		for (const message of [await failure(connect()), await failure(disconnect())]) {
			expect(message).toContain(`KIMI_CODE_HOME="${code}"`);
			expect(message).toContain(`KIMI_SHARE_DIR="${legacy}"`);
			expect(message).toContain("Nothing was changed");
		}

		expect(snapshot()).toEqual(before);
		expect(new KimiConnector().homeChoices()).toEqual([code, legacy]);
		expect(new KimiConnector().isConnected()).toBe(holds.length > 0);
		expect(new KimiConnector().getConfigPaths()).toEqual(
			[code, legacy].flatMap((dir) => [join(dir, "config.toml"), join(dir, "mcp.json")]),
		);
		const { message } = await new KimiConnector().inspectHealth();
		expect(message).toContain(code);
		expect(message).toContain(legacy);
		expect(message).toContain("signet connect kimi");
	});

	test("still reports an install when the other home cannot be read", async () => {
		await seed([".kimi"]);
		mkdirSync(join(code, "config.toml"));

		expect(new KimiConnector().isConnected()).toBe(true);
		expect((await new KimiConnector().inspectHealth()).message).toContain(`Signet is installed in ${legacy}.`);
		await expect(connect()).rejects.toThrow("Nothing was changed");

		rmSync(join(legacy, "config.toml"));
		mkdirSync(join(legacy, "config.toml"));
		expect(() => new KimiConnector().isInstalled()).toThrow();
		await expect(new KimiConnector().inspectHealth()).rejects.toThrow();
	});

	test("leaves both workspaces alone when the two homes belong to different ones", async () => {
		const other = otherWorkspace();
		await seed([".kimi-code", ".kimi"], other);
		const before = snapshot();

		await expect(connect()).rejects.toThrow("Nothing was changed");
		await expect(connect(other)).rejects.toThrow("Nothing was changed");
		await expect(disconnect()).rejects.toThrow("Nothing was changed");

		expect(snapshot()).toEqual(before);
		expect([owner(code), owner(legacy)]).toEqual([workspace, other]);
	});

	test.each([".kimi", ".kimi-code"])(
		"keeps to %s when only it holds Signet and the other home appears",
		async (name) => {
			const installed = join(home, name);
			const appeared = name === ".kimi" ? code : legacy;
			mkdirSync(installed);
			await connect();
			mkdirSync(appeared);

			await connect();

			expect(new KimiConnector().getConfigPaths()).toEqual([
				join(installed, "config.toml"),
				join(installed, "mcp.json"),
			]);
			expect(hooked(appeared)).toBe(false);
			await disconnect();
			expect(hooked(installed)).toBe(false);
		},
	);

	test("keeps to an install that has no ledger record", async () => {
		mkdirSync(legacy);
		await connect();
		rmSync(join(home, ".config", "signet", "connector-installs"), { recursive: true, force: true });
		rmSync(join(home, "appdata"), { recursive: true, force: true });
		mkdirSync(code);

		await connect();

		expect(hooked(legacy)).toBe(true);
		expect(hooked(code)).toBe(false);
	});

	test("treats a linked second home as the same home", async () => {
		mkdirSync(code);
		symlinkSync(code, legacy, "junction");

		await connect();
		await connect();

		expect(new KimiConnector().homeChoices()).toBeUndefined();
		expect(hooked(code)).toBe(true);
	});

	test("reconnects and disconnects only the home a variable names", async () => {
		await seed([".kimi-code", ".kimi"]);
		writeFileSync(join(code, "config.toml"), "");

		await connectIn("KIMI_SHARE_DIR", legacy);
		expect([hooked(code), hooked(legacy)]).toEqual([false, true]);

		await connectIn("KIMI_CODE_HOME", code);
		process.env.KIMI_SHARE_DIR = legacy;
		await disconnect();

		expect([hooked(code), hooked(legacy)]).toEqual([true, false]);
	});

	test("takes over only the named home from another workspace", async () => {
		const other = otherWorkspace();
		await seed([".kimi-code", ".kimi"], other);
		process.env.KIMI_SHARE_DIR = legacy;

		await expect(disconnect()).rejects.toThrow(`--path ${other}`);
		await connect();

		expect([owner(code), owner(legacy)]).toEqual([workspace, workspace]);
	});

	test("refuses to disconnect another workspace's install", async () => {
		mkdirSync(legacy);
		await connect();

		await expect(disconnect(join(home, "other-workspace"))).rejects.toThrow("Nothing was changed");
		expect(hooked(legacy)).toBe(true);
	});
});
