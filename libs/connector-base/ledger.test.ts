import "../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InstallLedger } from "./src/ledger";

let root: string;
let workspace: string;
let home: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "signet-ledger-"));
	workspace = join(root, "agents");
	home = join(root, "harness");
	mkdirSync(join(workspace, "skills", "alpha"), { recursive: true });
	mkdirSync(home, { recursive: true });
});

afterEach(() => {
	chmodSync(root, 0o700);
	rmSync(root, { recursive: true, force: true });
});

describe("InstallLedger", () => {
	it("restores prior bytes and removes created files on uninstall", () => {
		const config = join(home, "settings.json");
		const plugin = join(home, "plugin.js");
		writeFileSync(config, '{"user":true}\n');
		const ledger = InstallLedger.open(workspace, "demo");
		ledger.write(config, '{"user":true,"signet":1}\n');
		ledger.write(plugin, "plugin");
		const reopened = InstallLedger.open(workspace, "demo");
		reopened.write(config, '{"user":true,"signet":2}\n');
		const result = InstallLedger.open(workspace, "demo").uninstall();
		expect(readFileSync(config, "utf-8")).toBe('{"user":true}\n');
		expect(existsSync(plugin)).toBe(false);
		expect(result.restored).toEqual([config]);
		expect(result.removed).toEqual([plugin]);
		expect(InstallLedger.open(workspace, "demo").recorded).toBe(false);
	});

	it("keeps files the user changed after Signet wrote them", () => {
		const plugin = join(home, "plugin.js");
		InstallLedger.open(workspace, "demo").write(plugin, "plugin");
		writeFileSync(plugin, "user edit");
		const result = InstallLedger.open(workspace, "demo").uninstall();
		expect(readFileSync(plugin, "utf-8")).toBe("user edit");
		expect(result.kept).toEqual([plugin]);
	});

	it("aborts the write when the backup cannot be saved", () => {
		const config = join(home, "settings.json");
		writeFileSync(config, "user");
		const runtime = join(workspace, ".daemon");
		mkdirSync(runtime, { recursive: true });
		chmodSync(runtime, 0o500);
		expect(() => InstallLedger.open(workspace, "demo").write(config, "signet")).toThrow();
		chmodSync(runtime, 0o700);
		expect(readFileSync(config, "utf-8")).toBe("user");
	});

	it("links skills without replacing entries it does not own and removes only its links", () => {
		const target = join(home, "skills");
		mkdirSync(join(workspace, "skills", "beta"), { recursive: true });
		mkdirSync(target, { recursive: true });
		symlinkSync(join(root, "elsewhere"), join(target, "beta"));
		const conflicts = InstallLedger.open(workspace, "demo").linkSkills(join(workspace, "skills"), target);
		expect(conflicts).toEqual([join(target, "beta")]);
		expect(readlinkSync(join(target, "alpha"))).toBe(join(workspace, "skills", "alpha"));
		InstallLedger.open(workspace, "demo").uninstall();
		expect(existsSync(join(target, "alpha"))).toBe(false);
		expect(lstatSync(join(target, "beta")).isSymbolicLink()).toBe(true);
	});
});

describe("InstallLedger.transaction", () => {
	it("restores files, links and the ledger when the attempt fails", async () => {
		const config = join(home, "settings.json");
		writeFileSync(config, "before");
		const ledger = InstallLedger.open(workspace, "demo");
		ledger.write(join(home, "kept.js"), "v1");
		await expect(
			InstallLedger.transaction(workspace, "demo", [config], async () => {
				const attempt = InstallLedger.open(workspace, "demo");
				attempt.write(config, "after");
				attempt.write(join(home, "kept.js"), "v2");
				attempt.write(join(home, "new", "file.js"), "new");
				attempt.linkSkills(join(workspace, "skills"), join(home, "skills"));
				throw new Error("attempt failed");
			}),
		).rejects.toThrow("attempt failed");
		expect(readFileSync(config, "utf-8")).toBe("before");
		expect(readFileSync(join(home, "kept.js"), "utf-8")).toBe("v1");
		expect(existsSync(join(home, "new"))).toBe(false);
		expect(existsSync(join(home, "skills"))).toBe(false);
		InstallLedger.open(workspace, "demo").uninstall();
		expect(existsSync(join(home, "kept.js"))).toBe(false);
		expect(readFileSync(config, "utf-8")).toBe("before");
	});
});
