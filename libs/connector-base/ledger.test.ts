import "../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isSignetMcpServer } from "./src/clean";
import { InstallLedger } from "./src/ledger";
import { transaction } from "./src/transaction";

let root: string;
let workspace: string;
let home: string;
const saved = { HOME: process.env.HOME, APPDATA: process.env.APPDATA };

const open = (): InstallLedger => new InstallLedger(InstallLedger.id("demo", home)).enter(workspace);
const store = (): string => join(root, ".config", "signet", "connector-installs", InstallLedger.id("demo", home));

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "signet-ledger-"));
	process.env.HOME = root;
	process.env.APPDATA = join(root, ".config");
	workspace = join(root, "agents");
	home = join(root, "harness");
	mkdirSync(join(workspace, "skills", "alpha"), { recursive: true });
	mkdirSync(home, { recursive: true });
});

afterEach(() => {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

describe("InstallLedger", () => {
	it("restores prior bytes and removes created files on uninstall", () => {
		const config = join(home, "settings.json");
		const plugin = join(home, "plugin.js");
		writeFileSync(config, '{"user":true}\n');
		const ledger = open();
		ledger.write(config, '{"user":true,"signet":1}\n');
		ledger.write(plugin, "plugin");
		open().write(config, '{"user":true,"signet":2}\n');
		const result = open().uninstall();
		expect(readFileSync(config, "utf-8")).toBe('{"user":true}\n');
		expect(existsSync(plugin)).toBe(false);
		expect(result.restored).toEqual([config]);
		expect(result.removed).toEqual([plugin]);
		expect(readdirSync(join(store(), "backups"))).toEqual([]);
		expect(open().uninstall()).toEqual({ removed: [], restored: [], kept: [] });
	});

	it("keeps files the user changed after Signet wrote them, whatever they became", () => {
		const edited = join(home, "edited.js");
		const replaced = join(home, "replaced.js");
		const after = join(home, "after.js");
		const ledger = open();
		for (const path of [after, replaced, edited]) ledger.write(path, "plugin");
		writeFileSync(edited, "user edit");
		rmSync(replaced);
		mkdirSync(replaced);
		const result = open().uninstall();
		expect(readFileSync(edited, "utf-8")).toBe("user edit");
		expect(statSync(replaced).isDirectory()).toBe(true);
		expect(result.kept).toEqual([edited, replaced]);
		expect(existsSync(after)).toBe(false);
	});

	it("keeps the first backup when the same bytes are written again", () => {
		const plugin = join(home, "plugin.js");
		writeFileSync(plugin, "user");
		open().write(plugin, "signet");
		open().write(plugin, "signet");
		open().uninstall();
		expect(readFileSync(plugin, "utf-8")).toBe("user");
	});

	it("leaves a file the user edited alone on the second uninstall", () => {
		const plugin = join(home, "plugin.js");
		open().write(plugin, "signet");
		writeFileSync(plugin, "signet, edited");
		expect(open().uninstall().kept).toEqual([plugin]);
		expect(open().uninstall()).toEqual({ removed: [], restored: [], kept: [] });
		expect(readFileSync(plugin, "utf-8")).toBe("signet, edited");
	});

	it("takes only Signet's text out of a shared file the user changed", () => {
		const config = join(home, "settings.json");
		writeFileSync(config, "mine\n");
		const clean = (_path: string, text: string): string => text.replace("signet\n", "");
		const shared = (): InstallLedger => new InstallLedger(InstallLedger.id("demo", home), clean).enter(workspace);
		shared().write(config, "mine\nsignet\n");
		writeFileSync(config, "mine\nsignet\nadded\n");
		shared().write(config, "mine\nadded\nsignet\n");
		writeFileSync(config, "mine\nadded\nsignet\nagain\n");
		expect(shared().uninstall()).toEqual({ removed: [], restored: [config], kept: [config] });
		expect(readFileSync(config, "utf-8")).toBe("mine\nadded\nagain\n");
	});

	it("cleans a config the user moved behind a symlink after connect", () => {
		const config = join(home, "settings.json");
		const moved = join(root, "dotfiles.json");
		const clean = (_path: string, text: string): string => text.replace("signet\n", "");
		const ledger = new InstallLedger(InstallLedger.id("demo", home), clean).enter(workspace);
		ledger.write(config, "mine\nsignet\n");
		writeFileSync(moved, readFileSync(config));
		rmSync(config);
		symlinkSync(moved, config);
		expect(ledger.uninstall().kept).toEqual([config]);
		expect(readlinkSync(config)).toBe(moved);
		expect(readFileSync(moved, "utf-8")).toBe("mine\n");
	});

	it("keeps a backup another entry still needs", () => {
		const [first, second] = [join(home, "a.json"), join(home, "b.json")];
		for (const path of [first, second]) writeFileSync(path, "same");
		const clean = (path: string, text: string): string | null => (path === first ? null : text);
		const ledger = new InstallLedger(InstallLedger.id("demo", home), clean).enter(workspace);
		for (const path of [first, second]) ledger.write(path, "signet");
		writeFileSync(first, "unreadable");
		expect(ledger.uninstall()).toEqual({ removed: [], restored: [second], kept: [first] });
		writeFileSync(first, "signet");
		expect(open().uninstall().restored).toEqual([first]);
		expect(readFileSync(first, "utf-8")).toBe("same");
	});

	it("does not take over an install it cannot remove", () => {
		const config = join(home, "settings.json");
		const install = (): InstallLedger => new InstallLedger(InstallLedger.id("demo", home), () => null);
		install().enter(workspace).write(config, "signet");
		writeFileSync(config, "unreadable");
		expect(() => install().enter(join(root, "other"))).toThrow(config);
		expect(() => install().enter(workspace).write(config, "signet")).toThrow("could not parse");
		expect(readFileSync(config, "utf-8")).toBe("unreadable");
	});

	it("removes only bytecode from a plugin folder's cache", () => {
		const plugin = join(home, "plugin");
		const cache = join(plugin, "__pycache__");
		open().write(join(plugin, "client.py"), "signet");
		mkdirSync(join(cache, "personal.pyc"), { recursive: true });
		writeFileSync(join(cache, "personal.pyc", "notes.txt"), "mine");
		writeFileSync(join(cache, "client.cpython-313.pyc"), "bytecode");
		open().uninstall();
		expect(readdirSync(cache)).toEqual(["personal.pyc"]);
		expect(readFileSync(join(cache, "personal.pyc", "notes.txt"), "utf-8")).toBe("mine");
	});

	it.skipIf(process.platform === "win32")("restores the exact file mode whatever the umask", () => {
		const config = join(home, "settings.json");
		writeFileSync(config, "mine");
		chmodSync(config, 0o664);
		const umask = process.umask(0o077);
		try {
			open().write(config, "signet");
			open().uninstall();
		} finally {
			process.umask(umask);
		}
		expect(statSync(config).mode & 0o777).toBe(0o664);
	});

	it("does not take over a skill link the user made", () => {
		const target = join(home, "skills");
		mkdirSync(target);
		symlinkSync(join(workspace, "skills", "alpha"), join(target, "alpha"));
		expect(open().linkSkills(join(workspace, "skills"), target)).toEqual([]);
		open().uninstall();
		expect(readlinkSync(join(target, "alpha"))).toBe(join(workspace, "skills", "alpha"));
	});

	it.skipIf(process.platform === "win32").each([
		["original", false],
		["original", true],
		[null, false],
		[null, true],
	] as const)(
		"recovers from a kill while an outside process edits a file; original=%s, reconnect=%s",
		async (original, reconnect) => {
			const config = join(home, "config.toml");
			if (original !== null) writeFileSync(config, original);
			const script = `
				import { InstallLedger } from ${JSON.stringify(join(import.meta.dir, "src", "ledger.ts"))};
				import { writeFileSync } from "node:fs";
				const ledger = new InstallLedger(${JSON.stringify(InstallLedger.id("demo", home))}).enter(${JSON.stringify(workspace)});
				ledger.adopt(${JSON.stringify(config)}, () => {
					writeFileSync(${JSON.stringify(config)}, "half written");
					process.kill(process.pid, "SIGKILL");
				});`;
			const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env }, stderr: "pipe" });
			await child.exited;
			expect(child.signalCode).toBe("SIGKILL");
			if (reconnect) open().write(config, "connected again");
			const result = open().uninstall();
			open().uninstall();
			open().write(join(home, "other.js"), "signet");
			open().uninstall();
			expect(existsSync(config) ? readFileSync(config, "utf-8") : null).toBe(original);
			expect(result.kept.map((path) => readFileSync(path, "utf-8"))).toEqual(reconnect ? [] : ["half written"]);
			expect(result[original === null ? "removed" : "restored"]).toEqual([config]);
		},
	);

	it("aborts the write when the backup cannot be saved", () => {
		const config = join(home, "settings.json");
		writeFileSync(config, "user");
		const backup = join(store(), "backups", createHash("sha256").update("user").digest("hex"));
		mkdirSync(backup, { recursive: true });
		expect(() => open().write(config, "signet")).toThrow(backup);
		expect(readFileSync(config, "utf-8")).toBe("user");
	});

	it("keeps the previous record when a later write fails", () => {
		const config = join(home, "settings.json");
		writeFileSync(config, "user");
		open().write(config, "signet v1");
		expect(() =>
			open().write(config, "signet v2", {
				write: () => {
					throw new Error("disk full");
				},
			}),
		).toThrow("disk full");
		open().write(config, "signet v2");
		open().uninstall();
		expect(readFileSync(config, "utf-8")).toBe("user");
	});

	it.each([true, false])("writes and restores through a config symlink; target exists=%s", (exists) => {
		const real = join(root, "dotfiles", "settings.json");
		const config = join(home, "settings.json");
		mkdirSync(dirname(real), { recursive: true });
		if (exists) writeFileSync(real, "user");
		symlinkSync(real, config);
		open().write(config, "signet");
		expect(readFileSync(real, "utf-8")).toBe("signet");
		open().uninstall();
		expect(readlinkSync(config)).toBe(real);
		expect(existsSync(real) ? readFileSync(real, "utf-8") : null).toBe(exists ? "user" : null);
	});

	it("never keeps a Signet key in a backup", () => {
		const config = join(home, "settings.json");
		writeFileSync(config, '{"env":{"SIGNET_API_KEY":"sig_sk_abcdef_123456"},"mine":1}');
		open().write(config, "signet");
		for (const name of readdirSync(join(store(), "backups")))
			expect(readFileSync(join(store(), "backups", name), "utf-8")).toBe('{"env":{"SIGNET_API_KEY":""},"mine":1}');
	});

	it("undoes the first workspace's install when another workspace takes over the harness home", () => {
		const config = join(home, "settings.json");
		writeFileSync(config, "user");
		const ledger = open();
		ledger.write(config, "signet A");
		ledger.write(join(home, "only-a.js"), "a");
		const other = new InstallLedger(InstallLedger.id("demo", home)).enter(join(root, "other"));
		other.write(config, "signet B");
		expect(existsSync(join(home, "only-a.js"))).toBe(false);
		open().uninstall();
		expect(readFileSync(config, "utf-8")).toBe("user");
	});

	it("names one install whether or not the harness home exists yet", () => {
		const real = join(root, "real");
		mkdirSync(real);
		symlinkSync(real, join(root, "link"));
		const before = InstallLedger.id("demo", join(root, "link", "harness"));
		mkdirSync(join(real, "harness"));
		expect(InstallLedger.id("demo", join(root, "link", "harness"))).toBe(before);
		expect(InstallLedger.id("demo", join(real, "harness"))).toBe(before);
		expect(InstallLedger.id("demo", home)).not.toBe(before);
	});

	it("links skills without replacing entries it does not own and removes only its links", () => {
		const target = join(home, "skills");
		mkdirSync(join(workspace, "skills", "beta"), { recursive: true });
		mkdirSync(target, { recursive: true });
		symlinkSync(join(root, "elsewhere"), join(target, "beta"));
		const conflicts = open().linkSkills(join(workspace, "skills"), target);
		expect(conflicts).toEqual([join(target, "beta")]);
		expect(readlinkSync(join(target, "alpha"))).toBe(join(workspace, "skills", "alpha"));
		open().uninstall();
		expect(existsSync(join(target, "alpha"))).toBe(false);
		expect(lstatSync(join(target, "beta")).isSymbolicLink()).toBe(true);
	});
});

describe("replay over what is there now", () => {
	const HERE = [
		"same",
		"edited",
		"absent",
		"file",
		"folder",
		"link to file",
		"link to folder",
		"dangling link",
		"blocked",
	];
	const KINDS = ["file", "file over the person's", "folder", "link", "pending file", "pending file over the person's"];
	const cases = KINDS.flatMap((kind) => HERE.map((here) => [kind, here] as const));

	function tree(dir: string): Record<string, string> {
		const out: Record<string, string> = {};
		for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
			const path = join(entry.parentPath, entry.name);
			out[path] = entry.isSymbolicLink()
				? `link:${readlinkSync(path)}`
				: entry.isDirectory()
					? "folder"
					: readFileSync(path, "utf-8");
		}
		return out;
	}

	function record(kind: string, path: string): void {
		if (kind.endsWith("person's")) writeFileSync(path, "original");
		if (kind.startsWith("file")) open().write(path, "signet");
		if (kind === "link") open().link(join(workspace, "skills", "alpha"), path);
		if (kind === "folder") {
			open().write(join(path, "signet.js"), "signet");
			open().remove(join(path, "signet.js"));
		}
		if (kind.startsWith("pending"))
			expect(() =>
				open().adopt(path, () => {
					writeFileSync(path, "half written");
					throw new Error("cut off");
				}),
			).toThrow("cut off");
	}

	function change(here: string, kind: string, path: string): void {
		if (here === "same") return;
		if (here === "edited") {
			if (kind === "folder") writeFileSync(join(path, "mine.txt"), "mine");
			else if (kind !== "link") writeFileSync(path, "edited");
			else {
				rmSync(path);
				symlinkSync(join(root, "other-skill"), path);
			}
			return;
		}
		rmSync(path, { recursive: true });
		if (here === "file") writeFileSync(path, "mine");
		if (here === "folder") {
			mkdirSync(path);
			writeFileSync(join(path, "mine.txt"), "mine");
		}
		if (here === "link to file") symlinkSync(join(root, "mine", "file"), path);
		if (here === "link to folder") symlinkSync(join(root, "mine"), path);
		if (here === "dangling link") symlinkSync(join(root, "mine", "file", "gone"), path);
		if (here === "blocked") {
			rmSync(dirname(path), { recursive: true });
			writeFileSync(dirname(path), "mine");
		}
	}

	it.each(cases)("recorded %s, now %s", (kind, here) => {
		const pending = kind.startsWith("pending");
		const ours = here === "same" || (pending && (here === "edited" || here === "file"));
		const folder = kind === "folder" && (here === "edited" || here === "folder");
		const path = join(home, "nested", "item");
		mkdirSync(dirname(path));
		mkdirSync(join(root, "mine"));
		writeFileSync(join(root, "mine", "file"), "theirs");
		writeFileSync(join(home, "last.js"), "original last");
		open().write(join(home, "last.js"), "signet");
		record(kind, path);
		change(here, kind, path);
		const cut = pending && ours ? readFileSync(path, "utf-8") : null;
		const outside = tree(join(root, "mine"));
		const before = tree(home);

		const { kept } = open().uninstall();

		const after = tree(home);
		expect(after[join(home, "last.js")]).toBe("original last");
		const restored = kind.endsWith("person's") && (ours || (pending && here === "absent"));
		const expected: Record<string, string> = { ...before, [join(home, "last.js")]: "original last" };
		if (ours || restored) delete expected[path];
		if (restored) expected[path] = "original";
		expect(after).toEqual(expected);
		expect(tree(join(root, "mine"))).toEqual(outside);
		expect(kept.filter((item) => item.startsWith(home))).toEqual(ours || folder || here === "absent" ? [] : [path]);
		const copies = kept.filter((item) => !item.startsWith(home));
		expect(copies.map((item) => readFileSync(item, "utf-8"))).toEqual(cut === null ? [] : [cut]);
		if (kind.endsWith("person's") && !restored)
			expect(Object.values(tree(join(store(), "backups")))).toContain("original");

		const everything = tree(root);
		expect(open().uninstall()).toEqual({ removed: [], restored: [], kept: [] });
		expect(tree(root)).toEqual(everything);
	});

	it("puts a cut off file back when its folder is gone too", () => {
		const path = join(home, "nested", "item");
		mkdirSync(dirname(path));
		record("pending file over the person's", path);
		rmSync(dirname(path), { recursive: true });
		expect(open().uninstall()).toEqual({ removed: [], restored: [path], kept: [] });
		expect(readFileSync(path, "utf-8")).toBe("original");
	});

	it("removes a skill link whose workspace became a file, also inside a transaction", async () => {
		const path = join(home, "skills");
		open().link(join(workspace, "skills"), path);
		rmSync(workspace, { recursive: true });
		writeFileSync(workspace, "mine");
		await transaction([], async () => expect(open().uninstall().removed).toEqual([path]));
	});
});

describe("an install record that is there but cannot be read", () => {
	const breaks: readonly (readonly [string, () => string])[] = [
		["a file in place of its folder", () => replace(store(), (path) => writeFileSync(path, "mine"))],
		["a file in place of every install folder", () => replace(dirname(store()), (path) => writeFileSync(path, "mine"))],
		["a file in place of the backups", () => replace(join(store(), "backups"), (path) => writeFileSync(path, "mine"))],
		["a folder in place of the record", () => replace(join(store(), "ledger.json"), (path) => mkdirSync(path))],
		["a dangling link in place of its folder", () => replace(store(), (path) => symlinkSync(join(root, "gone"), path))],
		[
			"a dangling link in place of the record",
			() => replace(join(store(), "ledger.json"), (path) => symlinkSync("gone", path)),
		],
		[
			"a folder in place of one backup",
			() => {
				const [name = ""] = readdirSync(join(store(), "backups"));
				return replace(join(store(), "backups", name), (path) => mkdirSync(path));
			},
		],
	];

	function replace(path: string, put: (path: string) => void): string {
		rmSync(path, { recursive: true });
		put(path);
		return path;
	}

	it.each(breaks)("%s stops a disconnect before it changes anything", (_name, damage) => {
		const [first, last] = [join(home, "a.json"), join(home, "z.js")];
		writeFileSync(first, "original");
		open().write(first, "signet");
		open().write(last, "signet");
		const path = damage();
		expect(() => open().uninstall()).toThrow(path);
		expect(readFileSync(first, "utf-8")).toBe("signet");
		expect(readFileSync(last, "utf-8")).toBe("signet");
	});
});

describe("isSignetMcpServer", () => {
	it.each([
		{ command: "signet-mcp", args: [] },
		{ command: "/opt/signet/bin/signet", args: ["connector", "mcp", "gemini"] },
		{ command: ["/opt/wrapper", "signet", "connector", "mcp", "opencode"] },
		{ command: "C:\\signet\\signet.exe", env: { SIGNET_MCP_STDIO_WORKER: "1" } },
		{ command: "node", args: ["/x/signetai/dist/mcp-stdio.js"] },
		{ command: "node", args: ["C:\\x\\signetai\\bin\\mcp-stdio.js"] },
		{ url: "http://nas:3850/mcp" },
		{
			type: "remote",
			url: "https://x.test/mcp",
			headers: { Authorization: "Bearer {file:/h/plugins/.signet-api-key}" },
		},
	])("knows a form Signet wrote: %j", (entry) => {
		expect(isSignetMcpServer(entry)).toBe(true);
	});

	it.each([
		{ command: "/opt/personal-signet-helper" },
		{ command: "signet-notes", args: ["--signet"] },
		{ command: "node", args: ["/home/me/signet-tools/server.js"] },
		{ command: ["my-tool", "mcp"], environment: { SIGNET_AGENT_ID: "me" } },
		{ url: "https://signet.example.test/mcp" },
		"signet",
	])("leaves a form Signet never wrote: %j", (entry) => {
		expect(isSignetMcpServer(entry)).toBe(false);
	});
});

describe("transaction", () => {
	it("restores files, links and the ledger when the attempt fails", async () => {
		const real = join(root, "dotfiles.json");
		const config = join(home, "settings.json");
		const secret = join(home, "secret.env");
		writeFileSync(real, "before");
		symlinkSync(real, config);
		writeFileSync(secret, "mine", { mode: 0o600 });
		open().write(join(home, "kept.js"), "v1");
		await expect(
			transaction([config, secret], async () => {
				const attempt = open();
				writeFileSync(config, "in place");
				rmSync(secret);
				attempt.write(join(home, "kept.js"), "v2");
				attempt.write(join(home, "new", "file.js"), "new");
				attempt.linkSkills(join(workspace, "skills"), join(home, "skills"));
				throw new Error("attempt failed");
			}),
		).rejects.toThrow("attempt failed");
		expect(readlinkSync(config)).toBe(real);
		expect(readFileSync(real, "utf-8")).toBe("before");
		expect(statSync(secret).mode & 0o777).toBe(process.platform === "win32" ? 0o666 : 0o600);
		expect(readFileSync(join(home, "kept.js"), "utf-8")).toBe("v1");
		expect(existsSync(join(home, "new"))).toBe(false);
		expect(existsSync(join(home, "skills"))).toBe(false);
		open().uninstall();
		expect(existsSync(join(home, "kept.js"))).toBe(false);
	});

	it("leaves no ledger behind when a first attempt fails", async () => {
		writeFileSync(join(home, "settings.json"), "user");
		await expect(
			transaction([], async () => {
				open().write(join(home, "settings.json"), "signet");
				throw new Error("attempt failed");
			}),
		).rejects.toThrow("attempt failed");
		expect(readFileSync(join(home, "settings.json"), "utf-8")).toBe("user");
		expect(existsSync(join(root, ".config"))).toBe(false);
	});
});

describe("backups of a shared config the person edits", () => {
	const clean = (_path: string, text: string): string => text.replace("signet\n", "");
	const shared = (): InstallLedger => new InstallLedger(InstallLedger.id("demo", home), clean).enter(workspace);
	const backups = (): string[] => readdirSync(join(store(), "backups"));

	it("leaves none behind after edited connect and disconnect cycles", () => {
		const config = join(home, "config");
		writeFileSync(config, "mine 0\n");
		for (let i = 1; i <= 5; i++) {
			shared().write(config, `${readFileSync(config, "utf-8")}signet\n`);
			writeFileSync(config, `mine ${i}\nsignet\n`);
			shared().uninstall();
			expect(readFileSync(config, "utf-8")).toBe(`mine ${i}\n`);
		}
		expect(backups()).toEqual([]);
	});

	it("keeps only the newest while connected", () => {
		const config = join(home, "config");
		writeFileSync(config, "mine 0\n");
		for (let i = 1; i <= 5; i++) {
			shared().write(config, `mine ${i - 1}\nsignet\n`);
			writeFileSync(config, `mine ${i}\nsignet\n`);
		}
		expect(backups()).toHaveLength(1);
		shared().write(config, "mine 5\nsignet\n");
		shared().uninstall();
		expect(readFileSync(config, "utf-8")).toBe("mine 5\n");
	});

	it("keeps the person's own file when they edit the one that replaced it", () => {
		const plugin = join(home, "plugin");
		writeFileSync(plugin, "their own plugin\n");
		open().write(plugin, "plugin v1\n");
		writeFileSync(plugin, "plugin v1, edited\n");
		open().write(plugin, "plugin v2\n");
		open().uninstall();
		expect(backups().map((name) => readFileSync(join(store(), "backups", name), "utf-8"))).toContain(
			"their own plugin\n",
		);
	});
});
