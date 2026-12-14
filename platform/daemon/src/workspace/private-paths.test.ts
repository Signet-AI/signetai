import { afterAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exposesWorkspacePrivatePath, isWorkspacePath, isWorkspacePrivatePath, resolvedPath } from "./private-paths";

const home = realpathSync(mkdtempSync(join(tmpdir(), "signet-private-paths-")));
const workspace = join(home, ".agents");
mkdirSync(join(workspace, ".daemon"), { recursive: true });
mkdirSync(join(workspace, "memory"), { recursive: true });
mkdirSync(join(home, "notes"), { recursive: true });
writeFileSync(join(workspace, ".daemon", "auth-secret"), "secret");

afterAll(() => {
	rmSync(home, { recursive: true, force: true });
});

describe("workspace private paths", () => {
	it("allows a parent folder only for walkers that skip hidden paths", async () => {
		expect(await exposesWorkspacePrivatePath(home, workspace, { skipsHiddenPaths: true })).toBe(false);
		expect(await exposesWorkspacePrivatePath(home, workspace, { skipsHiddenPaths: false })).toBe(true);
	});

	it("refuses roots inside or equal to private directories in either mode", async () => {
		for (const skipsHiddenPaths of [true, false]) {
			expect(await exposesWorkspacePrivatePath(join(workspace, ".daemon"), workspace, { skipsHiddenPaths })).toBe(true);
			expect(await exposesWorkspacePrivatePath(join(workspace, "memory"), workspace, { skipsHiddenPaths })).toBe(true);
			expect(await exposesWorkspacePrivatePath(workspace, workspace, { skipsHiddenPaths })).toBe(true);
			expect(await exposesWorkspacePrivatePath(join(home, "notes"), workspace, { skipsHiddenPaths })).toBe(false);
		}
	});

	it("refuses a root that links into a private directory", async () => {
		const link = join(home, "linked-daemon");
		symlinkSync(join(workspace, ".daemon"), link);
		expect(await exposesWorkspacePrivatePath(link, workspace, { skipsHiddenPaths: true })).toBe(true);
	});

	it("fails to check a root when a private root cannot be resolved", async () => {
		const agentsDir = join(home, ".agents-looped-root");
		mkdirSync(agentsDir, { recursive: true });
		symlinkSync(join(agentsDir, ".secrets"), join(agentsDir, ".secrets"));
		await expect(
			exposesWorkspacePrivatePath(join(home, "notes"), agentsDir, { skipsHiddenPaths: true }),
		).rejects.toThrow("ELOOP");
	});

	it("matches files by resolved path", async () => {
		const link = join(home, "linked-secret");
		symlinkSync(join(workspace, ".daemon", "auth-secret"), link);
		expect(await isWorkspacePrivatePath(await resolvedPath(join(workspace, ".daemon", "auth-secret")), workspace)).toBe(
			true,
		);
		expect(
			await isWorkspacePrivatePath(
				await resolvedPath(join(workspace, "memory", "..", ".daemon", "auth-secret")),
				workspace,
			),
		).toBe(true);
		expect(await isWorkspacePrivatePath(await resolvedPath(link), workspace)).toBe(true);
		expect(await isWorkspacePrivatePath(await resolvedPath(join(home, "notes", "a.md")), workspace)).toBe(false);
	});

	it("resolvedPath keeps a path that does not resolve", async () => {
		const loop = join(home, "looped-file");
		symlinkSync(loop, loop);
		expect(await resolvedPath(join(home, "missing", "a.md"))).toBe(join(home, "missing", "a.md"));
		expect(await resolvedPath(loop)).toBe(loop);
		expect(await resolvedPath(join(home, "bad\0path"))).toBe(join(home, "bad\0path"));
		expect(await exposesWorkspacePrivatePath(loop, workspace, { skipsHiddenPaths: true })).toBe(false);
	});

	it("trims a user path but not a configured root", async () => {
		const agentsDir = join(home, ".agents-spaced");
		const spaced = join(agentsDir, "vault ");
		mkdirSync(spaced, { recursive: true });
		mkdirSync(join(agentsDir, "vault"), { recursive: true });
		writeFileSync(
			join(agentsDir, "workspace-layout.json"),
			JSON.stringify({ version: 2, overrides: { secrets: "vault " } }),
		);
		expect(await isWorkspacePrivatePath(join(spaced, "x.jsonl"), agentsDir)).toBe(true);
		expect(await isWorkspacePrivatePath(join(agentsDir, "vault", "x.jsonl"), agentsDir)).toBe(false);
		expect(await resolvedPath(` ${join(home, "notes")} `)).toBe(join(home, "notes"));
	});

	it("matches every private root of each layout", async () => {
		const v2 = join(home, ".agents-v2");
		mkdirSync(v2, { recursive: true });
		writeFileSync(join(v2, "workspace-layout.json"), JSON.stringify({ version: 2 }));
		const cases = [
			{ agentsDir: workspace, roots: [".daemon", ".secrets", "memory"] },
			{ agentsDir: v2, roots: ["runtime", ".daemon", ".secrets", "data", "transcripts"] },
		];
		const outside = join(home, "notes", "x.jsonl");
		writeFileSync(outside, "{}\n");
		for (const { agentsDir, roots } of cases) {
			for (const root of roots) {
				const path = join(agentsDir, root, "x.jsonl");
				mkdirSync(join(agentsDir, root), { recursive: true });
				writeFileSync(path, "{}\n");
				expect(await isWorkspacePrivatePath(path, agentsDir)).toBe(true);
			}
			expect(await isWorkspacePrivatePath(outside, agentsDir)).toBe(false);
		}
	});

	it("isWorkspacePrivatePath makes no sync file calls", async () => {
		const agentsDir = join(home, ".agents-async");
		for (const root of ["runtime", ".daemon", ".secrets", "data", "transcripts"]) {
			mkdirSync(join(agentsDir, root), { recursive: true });
		}
		writeFileSync(join(agentsDir, "workspace-layout.json"), JSON.stringify({ version: 2 }));
		const inside = join(agentsDir, ".secrets", "x.jsonl");
		const outside = join(home, "notes", "async.jsonl");
		const spies = [
			spyOn(fs, "existsSync"),
			spyOn(fs, "readFileSync"),
			spyOn(fs, "realpathSync"),
			spyOn(fs, "statSync"),
		];
		try {
			expect(await isWorkspacePrivatePath(inside, agentsDir)).toBe(true);
			expect(await isWorkspacePrivatePath(outside, agentsDir)).toBe(false);
			for (const spy of spies) expect(spy).not.toHaveBeenCalled();
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	it("isWorkspacePrivatePath honors a workspace-layout.json change between calls", async () => {
		const agentsDir = join(home, ".agents-moved");
		const layoutFile = join(agentsDir, "workspace-layout.json");
		for (const vault of ["vault-a", "vault-b", "vault-long"]) mkdirSync(join(agentsDir, vault), { recursive: true });
		const inB = join(agentsDir, "vault-b", "x.jsonl");
		const inLong = join(agentsDir, "vault-long", "x.jsonl");
		const layout = (secrets: string) => JSON.stringify({ version: 2, overrides: { secrets } });

		writeFileSync(layoutFile, layout("vault-a"));
		expect(await isWorkspacePrivatePath(inB, agentsDir)).toBe(false);

		writeFileSync(layoutFile, layout("vault-b"));
		expect(await isWorkspacePrivatePath(inB, agentsDir)).toBe(true);
		expect(await isWorkspacePrivatePath(inLong, agentsDir)).toBe(false);

		writeFileSync(layoutFile, layout("vault-long"));
		expect(await isWorkspacePrivatePath(inLong, agentsDir)).toBe(true);
		expect(await isWorkspacePrivatePath(inB, agentsDir)).toBe(false);
	});
	it("isWorkspacePrivatePath honors a layout file that appears and is removed later", async () => {
		const agentsDir = join(home, ".agents-appearing");
		mkdirSync(join(agentsDir, "data"), { recursive: true });
		const inData = join(agentsDir, "data", "x.jsonl");
		const layoutFile = join(agentsDir, "workspace-layout.json");

		expect(await isWorkspacePrivatePath(inData, agentsDir)).toBe(false);
		writeFileSync(layoutFile, JSON.stringify({ version: 2 }));
		expect(await isWorkspacePrivatePath(inData, agentsDir)).toBe(true);
		rmSync(layoutFile);
		expect(await isWorkspacePrivatePath(inData, agentsDir)).toBe(false);
	});

	it("isWorkspacePrivatePath honors a root replaced by a symlink to another directory", async () => {
		const agentsDir = join(home, ".agents-relinked");
		const secrets = join(agentsDir, ".secrets");
		const elsewhere = join(home, "elsewhere-vault");
		mkdirSync(secrets, { recursive: true });
		mkdirSync(elsewhere, { recursive: true });
		writeFileSync(join(agentsDir, "workspace-layout.json"), JSON.stringify({ version: 2 }));
		const inElsewhere = join(elsewhere, "x.jsonl");

		expect(await isWorkspacePrivatePath(inElsewhere, agentsDir)).toBe(false);
		renameSync(secrets, join(agentsDir, ".secrets-old"));
		symlinkSync(elsewhere, secrets);
		expect(await isWorkspacePrivatePath(inElsewhere, agentsDir)).toBe(true);
	});

	it("isWorkspacePath matches every layout directory moved outside the workspace", async () => {
		const agentsDir = join(home, ".agents-layout");
		const moved = ["data", "cache", "files", "imports", "skills"].map((name) => join(home, `outer-${name}`));
		for (const folder of [agentsDir, ...moved]) mkdirSync(folder, { recursive: true });
		writeFileSync(
			join(agentsDir, "workspace-layout.json"),
			JSON.stringify({
				version: 2,
				overrides: { data: moved[0], cache: moved[1], files: moved[2], imports: moved[3], skills: moved[4] },
			}),
		);
		for (const folder of moved) expect(await isWorkspacePath(join(folder, "x.jsonl"), agentsDir)).toBe(true);
		expect(await isWorkspacePath(join(home, "notes", "x.jsonl"), agentsDir)).toBe(false);
	});

	it("isWorkspacePath matches the whole workspace and private roots moved outside it", async () => {
		const agentsDir = join(home, ".agents-whole");
		const vault = join(home, "outer-vault");
		for (const folder of [join(agentsDir, "agents", "a"), join(agentsDir, "memory"), vault]) {
			mkdirSync(folder, { recursive: true });
		}
		writeFileSync(
			join(agentsDir, "workspace-layout.json"),
			JSON.stringify({ version: 2, overrides: { secrets: vault } }),
		);
		const inside = [
			join(agentsDir, "x.jsonl"),
			join(agentsDir, "agents", "a", "x.jsonl"),
			join(agentsDir, "memory", "x.jsonl"),
			join(vault, "x.jsonl"),
		];
		for (const path of inside) expect(await isWorkspacePath(path, agentsDir)).toBe(true);
		expect(await isWorkspacePath(join(home, "notes", "x.jsonl"), agentsDir)).toBe(false);
		expect(await isWorkspacePath(join(`${agentsDir}-other`, "x.jsonl"), agentsDir)).toBe(false);
		expect(await isWorkspacePrivatePath(join(agentsDir, "agents", "a", "x.jsonl"), agentsDir)).toBe(false);
	});

	it("isWorkspacePrivatePath fails when a private root cannot be resolved", async () => {
		const agentsDir = join(home, ".agents-looped");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(join(agentsDir, "workspace-layout.json"), JSON.stringify({ version: 2 }));
		symlinkSync(join(agentsDir, ".secrets"), join(agentsDir, ".secrets"));
		await expect(isWorkspacePrivatePath(join(home, "notes", "x.jsonl"), agentsDir)).rejects.toThrow("ELOOP");
	});

	it.skipIf(process.platform === "win32")(
		"isWorkspacePrivatePath fails when the layout file cannot be checked",
		async () => {
			const agentsDir = join(home, ".agents-locked");
			mkdirSync(join(agentsDir, "data"), { recursive: true });
			writeFileSync(join(agentsDir, "workspace-layout.json"), JSON.stringify({ version: 2 }));
			chmodSync(agentsDir, 0o000);
			try {
				await expect(isWorkspacePrivatePath(join(agentsDir, "data", "x.jsonl"), agentsDir)).rejects.toThrow("EACCES");
			} finally {
				chmodSync(agentsDir, 0o700);
			}
		},
	);
});
