import "../../tests/support/connector-safety.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { InstallLedger } from "./src/ledger";

const SEED = 0x51617e7;
const RUNS = 600;
const CHANGES = ["edit", "delete", "file", "folder", "link to file", "link to folder", "dangling link"] as const;
const PARENT_CHANGES = ["parent is a file", "parent is a link"] as const;
const saved = { HOME: process.env.HOME, APPDATA: process.env.APPDATA };
let base = "";

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "signet-model-"));
});

afterEach(() => {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(base, { recursive: true, force: true });
});

function random(seed: number): (below: number) => number {
	let state = seed;
	return (below) => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
	};
}

function tree(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const name of existsSync(dir) ? readdirSync(dir) : []) {
		const path = join(dir, name);
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) out.set(path, `link:${readlinkSync(path)}`);
		else if (stat.isFile()) out.set(path, readFileSync(path, "utf-8"));
		else for (const [key, value] of [[path, "folder"] as const, ...tree(path)]) out.set(key, value);
	}
	return out;
}

function check(ok: boolean, rule: string): void {
	if (!ok) throw new Error(rule);
}

function run(seed: number): void {
	const below = random(seed);
	const root = join(base, String(seed));
	process.env.HOME = root;
	process.env.APPDATA = join(root, ".config");
	const [home, skills, populated] = [join(root, "home"), join(root, "agents", "skills"), join(root, "populated")];
	const names = Array.from({ length: 3 + below(5) }, (_, i) => `${i}.${["cfg", "js", "link", "dir"][below(4)]}`);
	for (const dir of [join(home, "a"), join(home, "b"), skills, populated]) mkdirSync(dir, { recursive: true });
	for (const name of names) {
		mkdirSync(join(skills, name));
		if (name.endsWith("dir")) mkdirSync(join(populated, name));
		writeFileSync(
			join(populated, name.endsWith("dir") ? join(name, "inner.js") : name),
			below(2) === 0 ? "signet\n" : `theirs ${name}\n`,
		);
	}
	const clean = (_path: string, text: string): string => text.replace("signet\n", "");
	const id = InstallLedger.id("demo", home);
	const store = join(root, ".config", "signet", "connector-installs", id);
	const open = (): InstallLedger => new InstallLedger(id, clean).enter(join(root, "agents"));
	const outside = (): Map<string, string> =>
		new Map([...tree(home), ...tree(populated), ...tree(join(root, "agents"))]);
	const backups = (): string[] => [...tree(join(store, "backups")).keys()];

	const items = names.map((name) => join(home, ["a", "b", join("new", "c")][below(3)] ?? "a", name));
	const originals = new Map<string, string>();
	for (const path of items)
		if (/cfg|js/.test(path) && existsSync(dirname(path)) && below(3) > 0)
			originals.set(path, ["shared original\n", "shared original\n", `original ${basename(path)}\n`][below(3)] ?? "");
	for (const [path, text] of originals) writeFileSync(path, text);
	const held = (path: string, text: string, places: readonly string[]): boolean =>
		[path, ...places].some((place) => {
			const above = lstatSync(dirname(place), { throwIfNoEntry: false });
			return above?.isDirectory() && lstatSync(place, { throwIfNoEntry: false })?.isFile()
				? readFileSync(place, "utf-8") === text
				: false;
		});
	const safe = (places: readonly string[], step: string): void => {
		for (const [path, text] of originals) check(held(path, text, places), `${step}: an original is in no named place`);
	};

	const before = outside();
	let cut = false;
	const install = (path: string, how: number): void => {
		if (path.endsWith("link")) return void open().link(join(skills, basename(path)), path);
		const file = path.endsWith("dir") ? join(path, "inner.js") : path;
		const text = `${path.endsWith("cfg") ? (originals.get(path) ?? "") : ""}signet\n`;
		const stop = (write: string | null) => (): void => {
			if (write !== null) writeFileSync(file, write);
			throw new Error("interrupted");
		};
		if (how === 0) expect(() => open().write(file, text, { write: stop(null) })).toThrow("interrupted");
		else if (how === 1) expect(() => open().write(file, text, { write: stop(text) })).toThrow("interrupted");
		else if (how === 2 && file === path && existsSync(dirname(path))) {
			cut = true;
			expect(() => open().adopt(file, stop("half written\n"))).toThrow("interrupted");
		} else if (how === 3 && existsSync(dirname(file))) open().adopt(file, () => writeFileSync(file, text));
		else open().write(file, text);
	};
	for (const path of items) {
		install(path, below(9));
		safe(backups(), "connect");
	}
	if (below(3) === 0) for (const path of items) install(path, 4);

	const changed = below(4) > 0;
	for (const path of changed ? items : []) {
		if (below(2) === 0 || !lstatSync(dirname(path), { throwIfNoEntry: false })?.isDirectory()) continue;
		const kinds = below(3) === 0 ? PARENT_CHANGES : CHANGES;
		const change = kinds[below(kinds.length)];
		if (change === "edit" && lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
			writeFileSync(path, `${readFileSync(path, "utf-8")}mine\n`);
			continue;
		}
		const target = change?.startsWith("parent") ? dirname(path) : path;
		rmSync(target, { recursive: true, force: true });
		if (change === "file" || change === "parent is a file") writeFileSync(target, "mine\n");
		if (change === "folder") mkdirSync(target);
		if (change === "folder") writeFileSync(join(target, "mine.txt"), "mine\n");
		if (change === "link to file") symlinkSync(join(populated, names[0] ?? ""), target);
		if (change === "link to folder" || change === "parent is a link") symlinkSync(populated, target);
		if (change === "dangling link") symlinkSync(join(root, "gone"), target);
	}

	const record: { entries: { real: string; prior?: string | null }[] } = JSON.parse(
		readFileSync(join(store, "ledger.json"), "utf-8"),
	);
	const named = record.entries.flatMap(({ real, prior }) =>
		prior ? [`${createHash("sha256").update(real).digest("hex").slice(0, 16)}.${prior}`] : [],
	);
	const damaged = backups().find((path) => named.includes(basename(path)));
	if (damaged !== undefined && below(3) === 0) {
		const [bytes, disk] = [readFileSync(damaged), outside()];
		rmSync(damaged);
		if (below(2) === 0) writeFileSync(damaged, "damaged");
		let refusal = "";
		try {
			open().uninstall();
		} catch (error) {
			refusal = String(error);
		}
		check(refusal.includes(damaged), "damaged backup: not refused by name");
		check(Bun.deepEquals(outside(), disk), "damaged backup: files changed");
		writeFileSync(damaged, bytes);
	}

	const disk = outside();
	const { kept } = open().uninstall();
	const after = outside();
	safe(kept.includes(join(store, "backups")) ? [...kept, ...backups()] : kept, "disconnect");
	for (const [path, text] of disk)
		if (after.get(path) !== text)
			check(
				path.startsWith(home) && /signet\n|^folder$|^link:.*skills/.test(text),
				`disconnect: changed what is not Signet's (${path.startsWith(home) ? "home" : "outside"})`,
			);
	for (const path of after.keys()) check(disk.has(path), "disconnect: created a path");
	if (!cut && !changed) {
		check(Bun.deepEquals(after, before) && kept.length === 0, "untouched install: not everything came back");
		check(backups().length === 0, "untouched install: a backup stayed");
	}
	const everything = tree(root);
	const again = { removed: [], restored: [], kept: backups().length > 0 ? [join(store, "backups")] : [] };
	check(Bun.deepEquals(open().uninstall(), again), "second disconnect: not a no-op, or saved copies not named");
	check(Bun.deepEquals(tree(root), everything), "second disconnect: changed files");
}

test("random installs, interruptions and disk changes never lose an original", () => {
	const failures = Array.from({ length: RUNS }, (_, i) => SEED + i).flatMap((seed) => {
		try {
			run(seed);
			return [];
		} catch (error) {
			return [`seed ${seed}: ${error instanceof Error ? error.message : String(error)}`];
		}
	});
	expect(failures).toEqual([]);
}, 20_000);
