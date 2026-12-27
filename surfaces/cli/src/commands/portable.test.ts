import "../../../../tests/support/connector-safety.js";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { open, openConnection, maintenanceCall, type OpenOfflineCoreHost } from "@signet/core-binding";
import { resolveWorkspaceLayout } from "@signet/core";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
	symlinkSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { registerPortableCommands } from "./portable";
import { registerOrganizationTarget } from "../lib/organization-target.js";

const fixtureHost: OpenOfflineCoreHost = async (options) => {
	const handle = open(resolveWorkspaceLayout(options.workspace).database, {
		networkFilesystem: false,
		now: options.now,
		deferMigrations: true,
		requireWorkspaceLock: true,
	});
	return {
		mode: "offline",
		get epoch() {
			return handle.epoch;
		},
		call: async (op, payload) => maintenanceCall(handle, op, payload),
		initialize: async (now) => handle.connection().migrate({ now }),
		close: async () => handle.close(),
	};
};

async function runImport(
	workspace: string,
	bundle: string,
	args: readonly string[] = [],
	owned = false,
): Promise<void> {
	const program = new Command();
	registerPortableCommands(program, {
		AGENTS_DIR: workspace,
		daemonOwnsWorkspace: async () => owned,
		openOfflineCoreHost: fixtureHost,
	});
	await program.parseAsync(["node", "signet", "import", bundle, "--json", ...args]);
}

afterEach(() => {
	process.exitCode = 0;
});

test("portable exports create private files even with a permissive umask", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-private-export-"));
	const previous = process.umask(0);
	try {
		const workspace = join(root, "workspace");
		mkdirSync(join(workspace, "memory"), { recursive: true });
		open(join(workspace, "memory", "memories.db"), { networkFilesystem: false, now: new Date().toISOString() }).close();
		for (const json of [false, true]) {
			const program = new Command();
			registerPortableCommands(program, {
				AGENTS_DIR: workspace,
				daemonOwnsWorkspace: async () => false,
				openOfflineCoreHost: fixtureHost,
			});
			const output = join(root, json ? "bundle.json" : "bundle");
			await program.parseAsync(["node", "signet", "export", "bundle", "--output", output, ...(json ? ["--json"] : [])]);
			const path = json ? output : join(output, "memories.jsonl");
			if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
		}
	} finally {
		process.umask(previous);
		rmSync(root, { recursive: true, force: true });
	}
});

describe("signet import <bundle>", () => {
	test("validates the completion manifest before schema initialization", async () => {
		const root = mkdtempSync(join(tmpdir(), "portable-invalid-manifest-"));
		try {
			const workspace = join(root, "workspace");
			const bundle = join(root, "bundle.json");
			writeFileSync(bundle, JSON.stringify({ "manifest.json": "{" }));
			await runImport(workspace, bundle);
			expect(process.exitCode).toBe(1);
			expect(existsSync(join(workspace, "data", "signet.db"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("prints skipped vectors when the workspace has no matching active profile", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-portable-skipped-"));
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			const workspace = join(root, "workspace");
			const bundle = join(root, "bundle.json");
			writeFileSync(
				bundle,
				JSON.stringify({
					"manifest.json": JSON.stringify({ embeddingProfile: { model: "fixture", dimensions: 3 } }),
					"memories.jsonl": JSON.stringify({
						id: "vector",
						content: "evidence",
						agent_id: "alice",
						visibility: "private",
						embedding: [0.25, 0.5, 0.75],
					}),
				}),
			);
			await runImport(workspace, bundle);
			expect(process.exitCode).not.toBe(1);
			expect(log.mock.calls.flat().join("\n")).toContain("1 embeddings skipped");
		} finally {
			log.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("creates a v2 workspace when importing into a workspace without a database", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-portable-import-"));
		try {
			const workspace = join(root, "workspace");
			const bundle = join(root, "bundle.json");
			writeFileSync(
				bundle,
				JSON.stringify({ "manifest.json": '{"version":"1.0"}', "identity/AGENTS.md": "# Imported\n" }),
			);

			await runImport(workspace, bundle);

			expect(JSON.parse(readFileSync(join(workspace, "workspace-layout.json"), "utf-8")).version).toBe(2);
			expect(existsSync(join(workspace, "data", "signet.db"))).toBe(true);
			expect(readFileSync(join(workspace, "AGENTS.md"), "utf-8")).toBe("# Imported\n");
			expect(existsSync(join(workspace, "memory"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("keeps an existing v1 database in place", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-portable-import-v1-"));
		try {
			const workspace = join(root, "workspace");
			const bundle = join(root, "bundle.json");
			mkdirSync(join(workspace, "memory"), { recursive: true });
			writeFileSync(join(workspace, "memory", "memories.db"), "");
			writeFileSync(
				bundle,
				JSON.stringify({ "manifest.json": '{"version":"1.0"}', "identity/AGENTS.md": "# Imported\n" }),
			);

			await runImport(workspace, bundle);

			expect(existsSync(join(workspace, "workspace-layout.json"))).toBe(false);
			expect(existsSync(join(workspace, "data"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("refuses to touch the workspace while a daemon owns it", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-portable-import-owned-"));
		try {
			const workspace = join(root, "workspace");
			const bundle = join(root, "bundle.json");
			writeFileSync(
				bundle,
				JSON.stringify({ "manifest.json": '{"version":"1.0"}', "identity/AGENTS.md": "# Imported\n" }),
			);

			await runImport(workspace, bundle, [], true);

			expect(process.exitCode).toBe(1);
			expect(existsSync(workspace)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("rejects a bundle without agent identity before writing anything", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-portable-import-identity-"));
		let output = "";
		const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
			output += String(chunk);
			return true;
		});
		try {
			const workspace = join(root, "workspace");
			const bundle = join(root, "bundle.json");
			writeFileSync(
				bundle,
				JSON.stringify({
					"manifest.json": '{"version":"1.0"}',
					"identity/AGENTS.md": "# Imported\n",
					"memories.jsonl": JSON.stringify({ id: "m1", content: "legacy row" }),
				}),
			);

			await runImport(workspace, bundle);

			expect(process.exitCode).toBe(1);
			expect(output).toContain("database schema upgrade committed");
			expect(existsSync(join(workspace, "AGENTS.md"))).toBe(false);
			const db = openConnection(join(workspace, "data", "signet.db"), {
				readonly: true,
				networkFilesystem: false,
				now: new Date().toISOString(),
			});
			try {
				expect(db.prepare("SELECT COUNT(*) AS n FROM memories").get()).toEqual({ n: 0 });
			} finally {
				db.close();
			}
		} finally {
			stderr.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("preserves agent identity, scope, and visibility from the bundle", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-portable-import-scope-"));
		try {
			const workspace = join(root, "workspace");
			const bundle = join(root, "bundle.json");
			writeFileSync(
				bundle,
				JSON.stringify({
					"manifest.json": '{"version":"1.0"}',
					"memories.jsonl": JSON.stringify({
						id: "m1",
						content: "alice note",
						agent_id: "alice",
						scope: "project-x",
						visibility: "private",
					}),
					"entities.jsonl": JSON.stringify({ id: "e1", name: "Thing", agent_id: "alice" }),
				}),
			);

			await runImport(workspace, bundle);

			expect(process.exitCode).not.toBe(1);
			const db = openConnection(join(workspace, "data", "signet.db"), {
				readonly: true,
				networkFilesystem: false,
				now: new Date().toISOString(),
			});
			try {
				expect(db.prepare("SELECT agent_id, scope, visibility FROM memories WHERE id = 'm1'").get()).toEqual({
					agent_id: "alice",
					scope: "project-x",
					visibility: "private",
				});
				expect(db.prepare("SELECT agent_id FROM entities WHERE id = 'e1'").get()).toEqual({ agent_id: "alice" });
			} finally {
				db.close();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("retargets a legacy bundle to an explicit agent as private memories", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-portable-import-target-"));
		try {
			const workspace = join(root, "workspace");
			const bundle = join(root, "bundle.json");
			writeFileSync(
				bundle,
				JSON.stringify({
					"manifest.json": '{"version":"1.0"}',
					"memories.jsonl": JSON.stringify({ id: "m1", content: "legacy row" }),
				}),
			);

			await runImport(workspace, bundle, ["--agent", "bob"]);

			const db = openConnection(join(workspace, "data", "signet.db"), {
				readonly: true,
				networkFilesystem: false,
				now: new Date().toISOString(),
			});
			try {
				expect(db.prepare("SELECT agent_id, scope, visibility FROM memories WHERE id = 'm1'").get()).toEqual({
					agent_id: "bob",
					scope: null,
					visibility: "private",
				});
			} finally {
				db.close();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("reports file-write failure as partial after the database commit", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-portable-partial-"));
		let output = "";
		const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
			output += String(chunk);
			return true;
		});
		try {
			const workspace = join(root, "workspace");
			mkdirSync(join(workspace, "AGENTS.md"), { recursive: true });
			const bundle = join(root, "bundle.json");
			writeFileSync(
				bundle,
				JSON.stringify({
					"manifest.json": '{"version":"1.0"}',
					"identity/AGENTS.md": "cannot replace a directory",
					"memories.jsonl": JSON.stringify({
						id: "durable",
						content: "committed evidence",
						agent_id: "alice",
						visibility: "private",
					}),
				}),
			);
			await runImport(workspace, bundle);
			expect(process.exitCode).toBe(1);
			expect(output).toContain("Import partial: database committed");
			const db = openConnection(join(workspace, "data", "signet.db"), {
				readonly: true,
				networkFilesystem: false,
				now: new Date().toISOString(),
			});
			try {
				expect(db.query("SELECT content FROM memories WHERE id='durable'").get()).toEqual({
					content: "committed evidence",
				});
			} finally {
				db.close();
			}
		} finally {
			stderr.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("bundle paths cannot overwrite the database or escape through a symlink", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-portable-paths-"));
		try {
			const workspace = join(root, "workspace");
			const outside = join(root, "outside");
			mkdirSync(workspace);
			mkdirSync(outside);
			symlinkSync(outside, join(workspace, "skills"), "dir");
			const bundle = join(root, "bundle.json");
			writeFileSync(
				bundle,
				JSON.stringify({
					"manifest.json": '{"version":"1.0"}',
					"identity/data/signet.db": "not a database",
					"identity/../../escaped.md": "escape",
					"skills/escape.md": "symlink escape",
				}),
			);
			await runImport(workspace, bundle);
			expect(existsSync(join(root, "escaped.md"))).toBe(false);
			expect(existsSync(join(outside, "escape.md"))).toBe(false);
			const db = openConnection(join(workspace, "data", "signet.db"), {
				readonly: true,
				networkFilesystem: false,
				now: new Date().toISOString(),
			});
			try {
				expect(db.query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
			} finally {
				db.close();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("rejects oversized metadata before opening a database", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-portable-large-"));
		try {
			const workspace = join(root, "workspace");
			const bundle = join(root, "bundle.json");
			writeFileSync(bundle, JSON.stringify({ "agent.yaml": "x".repeat(16 * 1024 * 1024 + 1) }));
			await runImport(workspace, bundle);
			expect(process.exitCode).toBe(1);
			expect(existsSync(join(workspace, "data", "signet.db"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("the core lock defeats a false preflight ownership check", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-portable-race-"));
		try {
			const workspace = join(root, "workspace");
			mkdirSync(join(workspace, "memory"), { recursive: true });
			const holder = open(join(workspace, "memory", "memories.db"), {
				networkFilesystem: false,
				now: new Date().toISOString(),
			});
			try {
				const bundle = join(root, "bundle.json");
				writeFileSync(
					bundle,
					JSON.stringify({
						"manifest.json": '{"version":"1.0"}',
						"memories.jsonl": JSON.stringify({
							id: "race",
							content: "must not commit",
							agent_id: "alice",
							visibility: "private",
						}),
					}),
				);
				await runImport(workspace, bundle);
				expect(process.exitCode).toBe(1);
				expect(holder.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
			} finally {
				holder.close();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("rejects the retired overwrite conflict strategy", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-portable-import-conflict-"));
		try {
			const workspace = join(root, "workspace");
			const bundle = join(root, "bundle.json");
			writeFileSync(bundle, JSON.stringify({}));
			const program = new Command().exitOverride();
			registerPortableCommands(program, {
				AGENTS_DIR: workspace,
				daemonOwnsWorkspace: async () => false,
				openOfflineCoreHost: fixtureHost,
			});
			program.configureOutput({ writeErr: () => {} });

			await expect(
				program.parseAsync(["node", "signet", "import", bundle, "--json", "--conflict", "overwrite"]),
			).rejects.toThrow();
			expect(existsSync(workspace)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

test("bundle help describes a directory, not a ZIP archive", () => {
	const program = new Command();
	registerPortableCommands(program, {
		AGENTS_DIR: "/nonexistent",
		daemonOwnsWorkspace: async () => false,
		openOfflineCoreHost: fixtureHost,
	});
	const bundle = program.commands.find((command) => command.name() === "export")?.commands[0];
	const description = bundle?.options.find((option) => option.long === "--json")?.description;

	expect(description).toContain("directory");
	expect(description).not.toContain("ZIP");
});

test("the dashboard export row names a registered command and options", () => {
	const source = readFileSync(
		join(import.meta.dir, "../../../dashboard/src/components/settings/organization/operations.tsx"),
		"utf8",
	);
	const [name, subcommand, ...flags] = (/the same stream (signet .+?) writes/.exec(source)?.[1] ?? "").split(" ");
	const program = new Command();
	registerOrganizationTarget(program);
	registerPortableCommands(program, {
		AGENTS_DIR: "/nonexistent",
		daemonOwnsWorkspace: async () => false,
		openOfflineCoreHost: fixtureHost,
	});
	const command = program.commands.find((candidate) => candidate.name() === subcommand);
	const registered = [...program.options, ...(command?.commands[0]?.options ?? [])].map((option) => option.long);

	expect(name).toBe("signet");
	expect(command).toBeDefined();
	expect(flags.length).toBeGreaterThan(0);
	for (const flag of flags) expect(registered).toContain(flag);
});
