import { importOrganizationEvidence, type OrganizationImportOptions } from "./organization-import.js";
import { cliTarget } from "../lib/organization-target.js";
import { exportOrganizationData } from "./organization-export.js";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import {
	collectExportData,
	createFreshWorkspaceV2,
	hasExistingWorkspaceState,
	importBundle,
	loadSqliteVec,
	runMigrations,
	resolveWorkspaceLayout,
	serializeExportData,
} from "@signet/core";
import chalk from "chalk";
import { Command } from "commander";
import ora from "ora";
import Database from "../sqlite.js";
import { registerExportTranscriptsCommand, type ExportTranscriptsDeps } from "./export-transcripts.js";

interface PortableDeps extends ExportTranscriptsDeps {
	readonly daemonOwnsWorkspace: (agentsDir: string) => Promise<boolean>;
}

export function registerPortableCommands(program: Command, deps: PortableDeps): void {
	const exportCmd = program.command("export").description("Export agent data (portable bundle or session transcripts)");
	const bundleCmd = new Command("bundle")
		.description("Export agent identity, memories, and skills to a portable bundle")
		.option("-o, --output <path>", "Output file path")
		.option("--author <id>", "Organization export author (default: yourself)")
		.option("--all", "Export all readable organization evidence (admin only)")
		.option("--max-bytes <n>", "Organization export byte limit (default: 64 MiB)")
		.option("--include-embeddings", "Include embedding vectors (can be regenerated)")
		.option("--json", "Output as JSON instead of a directory (local exports only)")
		.action(async (options) => {
			if (cliTarget()?.remote) {
				if (!deps.fetchDaemonStream) throw new Error("Organization streaming transport is unavailable");
				if (options.includeEmbeddings)
					throw new Error("Organization exports contain evidence, not derived embedding vectors");
				await exportOrganizationData(deps.fetchDaemonStream, options);
				return;
			}
			const agentsDir = deps.AGENTS_DIR;
			const dbPath = resolveWorkspaceLayout(agentsDir).database;

			if (!existsSync(dbPath)) {
				console.error(chalk.red("  No memory database found. Nothing to export."));
				process.exit(1);
			}

			const spinner = ora("Collecting export data...").start();
			let db: ReturnType<typeof Database> | null = null;
			try {
				db = Database(dbPath, { readonly: true });
				try {
					loadSqliteVec(db);
				} catch {}

				const data = collectExportData(agentsDir, db, {
					includeEmbeddings: options.includeEmbeddings,
					includeSkills: true,
				});

				const fileMap = serializeExportData(data);
				const today = new Date().toISOString().slice(0, 10);
				const defaultName = `signet-export-${today}`;

				if (options.json) {
					const outPath = options.output || `${defaultName}.json`;
					writeFileSync(outPath, JSON.stringify(Object.fromEntries(fileMap), null, 2));
					spinner.succeed(`Exported to ${chalk.cyan(outPath)}`);
				} else {
					const outDir = options.output || defaultName;
					mkdirSync(outDir, { recursive: true });
					for (const [path, content] of fileMap) {
						const fullPath = join(outDir, path);
						mkdirSync(dirname(fullPath), { recursive: true });
						writeFileSync(fullPath, content);
					}
					spinner.succeed(`Exported to ${chalk.cyan(`${outDir}/`)}`);
				}

				console.log(chalk.dim(`  ${data.manifest.stats.memories} memories`));
				console.log(chalk.dim(`  ${data.manifest.stats.entities} entities`));
				console.log(chalk.dim(`  ${data.manifest.stats.relations} relations`));
				console.log(chalk.dim(`  ${data.manifest.stats.skills} skills`));
				console.log();
			} finally {
				if (db) {
					db.close();
				}
			}
		});
	exportCmd.addCommand(bundleCmd, { isDefault: true });

	registerExportTranscriptsCommand(exportCmd, deps);

	program
		.command("import <path>")
		.description("Import a local portable bundle or organization source evidence")
		.option("--agent <id>", "Target agent (required for organization imports)")
		.option("--json", "Input is JSON locally; machine-readable acknowledgement remotely")
		.option("--classification <id>", "Classification for organization source evidence")
		.option("--unclassified", "Explicitly import without a classification")
		.option("--as-evidence", "Preserve a portable or JSON file as source evidence, without restoring authority")
		.action(async (importPath: string, _options: OrganizationImportOptions, command: Command) => {
			const options = command.optsWithGlobals<OrganizationImportOptions>();
			if (cliTarget()?.remote) {
				if (!deps.fetchDaemonStream) throw new Error("Organization streaming transport is unavailable");
				return importOrganizationEvidence(importPath, options, deps.fetchDaemonStream);
			}
			const agentsDir = deps.AGENTS_DIR;

			if (!existsSync(importPath)) {
				console.error(chalk.red(`  Path not found: ${importPath}`));
				process.exit(1);
			}
			if (await deps.daemonOwnsWorkspace(agentsDir)) {
				console.error(chalk.red("  The Signet daemon is running and owns the workspace database."));
				console.error(chalk.dim("  Stop it with `signet daemon stop`, run the import, then start it again."));
				process.exitCode = 1;
				return;
			}
			const layout = hasExistingWorkspaceState(agentsDir)
				? resolveWorkspaceLayout(agentsDir)
				: createFreshWorkspaceV2(agentsDir);
			const dbPath = layout.database;

			const spinner = ora("Importing agent data...").start();
			const fileMap = options.json || importPath.endsWith(".json") ? loadJsonMap(importPath) : loadDirMap(importPath);

			mkdirSync(dirname(dbPath), { recursive: true });
			let db: ReturnType<typeof Database> | null = null;
			let result: ReturnType<typeof importBundle>;
			try {
				db = Database(dbPath);
				try {
					loadSqliteVec(db);
				} catch {}
				runMigrations(db);
				result = importBundle(
					db,
					{
						memories: fileMap.get("memories.jsonl"),
						entities: fileMap.get("entities.jsonl"),
						relations: fileMap.get("relations.jsonl"),
					},
					{ agentId: options.agent },
				);
			} catch (error) {
				spinner.fail("Import failed; nothing was written");
				console.error(chalk.red(`  ${error instanceof Error ? error.message : String(error)}`));
				process.exitCode = 1;
				return;
			} finally {
				if (db) {
					db.close();
				}
			}

			let identityCount = 0;
			for (const [path, content] of fileMap) {
				if (!path.startsWith("identity/")) continue;
				const name = path.replace("identity/", "");
				const destPath = resolveImportPath(agentsDir, name);
				if (!destPath) continue;
				writeFileSync(destPath, content);
				identityCount++;
			}

			const agentYaml = fileMap.get("agent.yaml");
			if (typeof agentYaml === "string") {
				writeFileSync(join(agentsDir, "agent.yaml"), agentYaml);
			}

			let skillCount = 0;
			for (const [path, content] of fileMap) {
				if (!path.startsWith("skills/")) continue;
				const destPath = resolveImportPath(agentsDir, path);
				if (!destPath) continue;
				mkdirSync(dirname(destPath), { recursive: true });
				writeFileSync(destPath, content);
				skillCount++;
			}

			spinner.succeed("Import complete");
			console.log(chalk.dim(`  ${result.memoriesImported} memories imported`));
			if (result.memoriesSkipped > 0) {
				console.log(chalk.dim(`  ${result.memoriesSkipped} memories skipped (id already exists)`));
			}
			console.log(chalk.dim(`  ${result.entitiesImported} entities imported`));
			console.log(chalk.dim(`  ${result.relationsImported} relations imported`));
			console.log(chalk.dim(`  ${identityCount} identity files written`));
			if (skillCount > 0) {
				console.log(chalk.dim(`  ${skillCount} skill files written`));
			}
			console.log();
		});
}

function loadJsonMap(path: string): Map<string, string> {
	const raw = readFileSync(path, "utf-8");
	const obj = JSON.parse(raw) as Record<string, string>;
	return new Map(Object.entries(obj));
}

function loadDirMap(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	loadDirRecursive(dir, "", out);
	return out;
}

function loadDirRecursive(dir: string, prefix: string, out: Map<string, string>): void {
	const entries = readdirSync(dir, { withFileTypes: true });
	for (const entry of entries) {
		const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			loadDirRecursive(fullPath, relPath, out);
			continue;
		}
		try {
			out.set(relPath, readFileSync(fullPath, "utf-8"));
		} catch {}
	}
}

function resolveImportPath(root: string, rel: string): string | null {
	const base = resolve(root);
	const path = resolve(root, rel);
	if (path === base || path.startsWith(`${base}${sep}`)) {
		return path;
	}
	return null;
}
