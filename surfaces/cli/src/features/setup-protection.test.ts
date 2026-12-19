import "../../../../tests/support/connector-safety.js";
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { persistWorkspaceLayout } from "@signet/core";
import { createWorkspaceSnapshot, getSnapshotProtection, saveSnapshotProtection } from "../lib/workspace-protection.js";
import { openConnection } from "@signet/core-binding";
import { enforceSetupProtection, refreshSnapshotProtection } from "./setup-protection.js";

const originalEnv = {
	OPENCLAW_CONFIG_PATH: process.env.OPENCLAW_CONFIG_PATH,
	HOME: process.env.HOME,
};

afterEach(() => {
	if (originalEnv.OPENCLAW_CONFIG_PATH === undefined) {
		delete process.env.OPENCLAW_CONFIG_PATH;
	} else {
		process.env.OPENCLAW_CONFIG_PATH = originalEnv.OPENCLAW_CONFIG_PATH;
	}

	if (originalEnv.HOME === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = originalEnv.HOME;
	}
});

function setupRepo(): {
	root: string;
	workspace: string;
	configPath: string;
} {
	const root = mkdtempSync(join(tmpdir(), "setup-protection-"));
	const workspace = join(root, "agents");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(join(workspace, "AGENTS.md"), "# test\n");
	writeFileSync(join(workspace, "agent.yaml"), "version: 1\n");
	writeFileSync(join(workspace, "SOUL.md"), "soul\n");
	writeFileSync(join(workspace, "IDENTITY.md"), "identity\n");
	writeFileSync(join(workspace, "USER.md"), "user\n");
	writeFileSync(join(workspace, "MEMORY.md"), "memory\n");
	mkdirSync(join(workspace, "memory"), { recursive: true });
	const db = openConnection(join(workspace, "memory", "memories.db"), {
		networkFilesystem: false,
		now: new Date().toISOString(),
		...{},
	});
	try {
		db.exec("CREATE TABLE IF NOT EXISTS marker (id INTEGER PRIMARY KEY, value TEXT)");
		db.exec("INSERT INTO marker (value) VALUES ('ready')");
	} finally {
		db.close();
	}
	spawnSync("git", ["init"], { cwd: workspace, windowsHide: true });

	const configPath = join(root, "openclaw.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			agents: {
				defaults: {
					workspace,
				},
			},
		}),
	);
	process.env.OPENCLAW_CONFIG_PATH = configPath;
	process.env.HOME = root;
	return { root, workspace, configPath };
}

describe("setup protection soft gate", () => {
	it("verifies canonical backup aliases and rejects an alias back into the workspace", async () => {
		const { root, workspace } = setupRepo();
		try {
			const backups = join(root, "backups");
			const alias = join(root, "backup-alias");
			mkdirSync(backups);
			symlinkSync(backups, alias, "junction");
			const snapshot = await createWorkspaceSnapshot(workspace, alias);
			expect(existsSync(join(snapshot.path, "memory", "memories.db"))).toBe(true);
			const inward = join(root, "inward-alias");
			symlinkSync(workspace, inward, "junction");
			await expect(createWorkspaceSnapshot(workspace, inward)).rejects.toThrow("Backup root must be outside workspace");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("removes failed snapshot artifacts before any protection receipt", async () => {
		const { root, workspace } = setupRepo();
		const backups = join(root, "backups");
		try {
			writeFileSync(join(workspace, "memory", "memories.db"), "not a database");
			await expect(createWorkspaceSnapshot(workspace, backups)).rejects.toThrow();
			expect(readdirSync(backups)).toEqual([]);
			expect(getSnapshotProtection(workspace)).toBeNull();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("fails non-interactive setup when workspace is linked and unprotected", async () => {
		const { root, workspace } = setupRepo();
		try {
			await expect(
				enforceSetupProtection({
					basePath: workspace,
					nonInteractive: true,
					allowUnprotectedWorkspace: false,
					createLocalBackup: false,
				}),
			).rejects.toThrow("OpenClaw workspace is linked");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("creates a local snapshot in non-interactive mode when requested", async () => {
		const { root, workspace } = setupRepo();
		try {
			const result = await enforceSetupProtection({
				basePath: workspace,
				nonInteractive: true,
				allowUnprotectedWorkspace: false,
				createLocalBackup: true,
			});
			expect(result.state).toBe("snapshot");
			expect(result.snapshotPath).not.toBeNull();
			if (result.snapshotPath) {
				expect(existsSync(result.snapshotPath)).toBe(true);
				const snapDb = openConnection(join(result.snapshotPath, "memory", "memories.db"), {
					networkFilesystem: false,
					now: new Date().toISOString(),
					...{ readonly: true },
				});
				try {
					const row = snapDb.prepare("SELECT COUNT(*) as count FROM marker").get();
					expect(row?.count).toBe(1);
				} finally {
					snapDb.close();
				}
			}
			expect(getSnapshotProtection(workspace)).toBe(result.snapshotPath);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("creates and recognizes a v2 snapshot at the resolved database path", async () => {
		const { root, workspace } = setupRepo();
		try {
			persistWorkspaceLayout(workspace, { version: 2 });
			rmSync(join(workspace, "memory"), { recursive: true, force: true });
			mkdirSync(join(workspace, "data"), { recursive: true });
			const db = openConnection(join(workspace, "data", "signet.db"), {
				networkFilesystem: false,
				now: new Date().toISOString(),
				...{},
			});
			try {
				db.exec("CREATE TABLE marker (id INTEGER PRIMARY KEY, value TEXT)");
				db.exec("INSERT INTO marker (value) VALUES ('v2')");
			} finally {
				db.close();
			}

			const snapshot = await createWorkspaceSnapshot(workspace, join(root, "backups"));
			saveSnapshotProtection(workspace, snapshot.path);
			expect(getSnapshotProtection(workspace)).toBe(snapshot.path);
			const snapDb = openConnection(join(snapshot.path, "data", "signet.db"), {
				networkFilesystem: false,
				now: new Date().toISOString(),
				...{ readonly: true },
			});
			try {
				expect(snapDb.prepare("SELECT value FROM marker").get()?.value).toBe("v2");
			} finally {
				snapDb.close();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("refreshes snapshot protection after later setup mutations", async () => {
		const { root, workspace } = setupRepo();
		try {
			const result = await enforceSetupProtection({
				basePath: workspace,
				nonInteractive: true,
				allowUnprotectedWorkspace: false,
				createLocalBackup: true,
			});
			expect(result.state).toBe("snapshot");
			expect(result.snapshotPath).not.toBeNull();
			if (!result.snapshotPath) {
				throw new Error("expected snapshot path");
			}

			const db = openConnection(join(workspace, "memory", "memories.db"), {
				networkFilesystem: false,
				now: new Date().toISOString(),
				...{},
			});
			try {
				db.exec("INSERT INTO marker (value) VALUES ('after')");
			} finally {
				db.close();
			}

			const refreshed = await refreshSnapshotProtection(workspace, result);
			expect(refreshed.state).toBe("snapshot");
			expect(refreshed.snapshotPath).not.toBeNull();
			expect(refreshed.snapshotPath).not.toBe(result.snapshotPath);
			if (!refreshed.snapshotPath) {
				throw new Error("expected refreshed snapshot path");
			}

			const snapDb = openConnection(join(refreshed.snapshotPath, "memory", "memories.db"), {
				networkFilesystem: false,
				now: new Date().toISOString(),
				...{ readonly: true },
			});
			try {
				const row = snapDb.prepare("SELECT COUNT(*) as count FROM marker").get();
				expect(row?.count).toBe(2);
			} finally {
				snapDb.close();
			}
			expect(getSnapshotProtection(workspace)).toBe(refreshed.snapshotPath);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("allows explicit bypass in non-interactive mode", async () => {
		const { root, workspace } = setupRepo();
		try {
			const result = await enforceSetupProtection({
				basePath: workspace,
				nonInteractive: true,
				allowUnprotectedWorkspace: true,
				createLocalBackup: false,
			});
			expect(result.state).toBe("bypass");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("passes immediately when origin remote is configured", async () => {
		const { root, workspace } = setupRepo();
		try {
			spawnSync("git", ["remote", "add", "origin", "git@github.com:test/private.git"], {
				cwd: workspace,
				windowsHide: true,
			});
			const result = await enforceSetupProtection({
				basePath: workspace,
				nonInteractive: true,
				allowUnprotectedWorkspace: false,
				createLocalBackup: false,
			});
			expect(result.state).toBe("remote");
			expect(result.origin).toContain("github.com:test/private.git");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("enforces assumed openclaw linkage even before config patch is applied", async () => {
		const root = mkdtempSync(join(tmpdir(), "setup-protection-"));
		const workspace = join(root, "agents");
		try {
			mkdirSync(workspace, { recursive: true });
			writeFileSync(join(workspace, "AGENTS.md"), "# test\n");
			spawnSync("git", ["init"], { cwd: workspace, windowsHide: true });
			process.env.OPENCLAW_CONFIG_PATH = join(root, "missing-openclaw.json");
			await expect(
				enforceSetupProtection({
					basePath: workspace,
					nonInteractive: true,
					allowUnprotectedWorkspace: false,
					createLocalBackup: false,
					assumeOpenClawLinked: true,
				}),
			).rejects.toThrow("OpenClaw workspace is linked");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("excludes daemon snapshot allocations while retaining ordinary backups", async () => {
		const root = mkdtempSync(join(tmpdir(), "setup-protection-"));
		const workspace = join(root, "agents");
		try {
			mkdirSync(join(workspace, "backups", "core"), { recursive: true });
			writeFileSync(join(workspace, "backups", "core", "allocated.db"), "allocation");
			writeFileSync(join(workspace, "backups", "keep.txt"), "backup");
			const snapshot = await createWorkspaceSnapshot(workspace, join(root, "snapshots"));
			expect(existsSync(join(snapshot.path, "backups", "core"))).toBe(false);
			expect(readFileSync(join(snapshot.path, "backups", "keep.txt"), "utf8")).toBe("backup");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps two snapshots taken in the same millisecond", async () => {
		const root = mkdtempSync(join(tmpdir(), "setup-protection-"));
		const workspace = join(root, "agents");
		try {
			mkdirSync(workspace, { recursive: true });
			writeFileSync(join(workspace, "AGENTS.md"), "agents");
			setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
			const first = await createWorkspaceSnapshot(workspace, join(root, "backups"));
			const second = await createWorkspaceSnapshot(workspace, join(root, "backups"));
			expect(second.path).not.toBe(first.path);
			expect(readFileSync(join(second.path, "AGENTS.md"), "utf8")).toBe("agents");
		} finally {
			setSystemTime();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects snapshot roots inside the workspace tree", async () => {
		const root = mkdtempSync(join(tmpdir(), "setup-protection-"));
		const workspace = join(root, "agents");
		try {
			mkdirSync(workspace, { recursive: true });
			await expect(createWorkspaceSnapshot(workspace, join(workspace, "backups"))).rejects.toThrow(
				"Backup root must be outside workspace",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("stores snapshot protection marker under .daemon and clears legacy marker", async () => {
		const root = mkdtempSync(join(tmpdir(), "setup-protection-"));
		const workspace = join(root, "agents");
		try {
			mkdirSync(workspace, { recursive: true });
			const snapshot = join(root, "backup", "agents-20260327T120000Z");
			const legacy = join(workspace, ".signet-workspace-protection.json");
			writeFileSync(legacy, '{"source":"legacy"}\n');

			saveSnapshotProtection(workspace, snapshot);

			const marker = join(workspace, ".daemon", "workspace-protection.json");
			expect(existsSync(marker)).toBe(true);
			expect(existsSync(legacy)).toBe(false);
			const parsed = JSON.parse(readFileSync(marker, "utf-8"));
			expect(parsed.source).toBe(workspace);
			expect(parsed.snapshot).toBe(snapshot);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("falls back to an external backup root when workspace contains ~/.signet/backups", async () => {
		const root = mkdtempSync(join(tmpdir(), "setup-protection-"));
		const home = join(root, "home");
		const workspace = join(home, ".signet");
		try {
			mkdirSync(workspace, { recursive: true });
			process.env.HOME = home;

			const snap = await createWorkspaceSnapshot(workspace);
			expect(existsSync(snap.path)).toBe(true);
			expect(snap.path.startsWith(`${workspace}${sep}`)).toBe(false);
			expect(snap.root.startsWith(`${workspace}${sep}`)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
