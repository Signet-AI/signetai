import { importOrganizationEvidence, type OrganizationImportOptions } from "./organization-import.js";
import { cliTarget } from "../lib/organization-target.js";
import { exportOrganizationData } from "./organization-export.js";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	createFreshWorkspaceV2,
	hasExistingWorkspaceState,
	resolveWorkspaceLayout,
	resolveSqliteJournalConfig,
} from "@signet/core";
import type { OfflineCoreHost, OpenOfflineCoreHost } from "@signet/core-binding";
import {
	collectExportData,
	importBundle,
	portablePrincipal,
	isPortableIdentityFile,
	resolveImportPath,
	serializeExportData,
} from "../lib/portable-files.js";
import chalk from "chalk";
import { Command } from "commander";
import ora from "ora";
import { registerExportTranscriptsCommand, type ExportTranscriptsDeps } from "./export-transcripts.js";

interface PortableDeps extends ExportTranscriptsDeps {
	readonly openOfflineCoreHost: OpenOfflineCoreHost;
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
		.option("--json", "Output as JSON instead of ZIP")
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
			let host: OfflineCoreHost | null = null;
			try {
				host = await openHost(deps, "read", "prefer");

				const data = await collectExportData(agentsDir, host, {
					includeEmbeddings: options.includeEmbeddings,
					includeSkills: true,
				});

				const fileMap = serializeExportData(data);
				const today = new Date().toISOString().slice(0, 10);
				const defaultName = `signet-export-${today}`;

				if (options.json) {
					const outPath = options.output || `${defaultName}.json`;
					writeFileSync(outPath, JSON.stringify(Object.fromEntries(fileMap), null, 2), { mode: 0o600, flag: "wx" });
					spinner.succeed(`Exported to ${chalk.cyan(outPath)}`);
				} else {
					const outDir = options.output || defaultName;
					mkdirSync(outDir, { recursive: true });
					for (const [path, content] of fileMap) {
						const fullPath = join(outDir, path);
						mkdirSync(dirname(fullPath), { recursive: true });
						writeFileSync(fullPath, content, { mode: 0o600, flag: "wx" });
					}
					spinner.succeed(`Exported to ${chalk.cyan(`${outDir}/`)}`);
				}

				console.log(chalk.dim(`  ${data.manifest.stats.memories} memories`));
				console.log(chalk.dim(`  ${data.manifest.stats.entities} entities`));
				console.log(chalk.dim(`  ${data.manifest.stats.relations} relations`));
				console.log(chalk.dim(`  ${data.manifest.stats.skills} skills`));
				console.log();
			} finally {
				if (host) {
					await host.close();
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
			let fileMap: Map<string, string>;
			try {
				fileMap = options.json || importPath.endsWith(".json") ? loadJsonMap(importPath) : loadDirMap(importPath);
			} catch (error) {
				spinner.fail("Import input rejected; no database was opened");
				console.error(chalk.red(`  ${error instanceof Error ? error.message : String(error)}`));
				process.exitCode = 1;
				return;
			}

			mkdirSync(dirname(dbPath), { recursive: true });
			let host: OfflineCoreHost | null = null;
			let result: Awaited<ReturnType<typeof importBundle>>;
			let upgraded = false;
			try {
				host = await openHost(deps, "write", "refuse");
				const migration = await host.initialize(new Date().toISOString());
				upgraded = migration.applied.length > 0;
				result = await importBundle(
					host,
					{
						memories: fileMap.get("memories.jsonl"),
						entities: fileMap.get("entities.jsonl"),
						relations: fileMap.get("relations.jsonl"),
					},
					{ agentId: options.agent },
				);
			} catch (error) {
				spinner.fail(
					upgraded
						? "Bundle import was not acknowledged; the database schema upgrade committed"
						: "Bundle import was not acknowledged; verify database state before retrying",
				);
				console.error(chalk.red(`  ${error instanceof Error ? error.message : String(error)}`));
				process.exitCode = 1;
				return;
			} finally {
				if (host) {
					await host.close();
				}
			}

			try {
				let identityCount = 0;
				for (const [path, content] of fileMap) {
					if (!path.startsWith("identity/")) continue;
					const name = path.replace("identity/", "");
					if (!isPortableIdentityFile(name)) continue;
					const destPath = resolveImportPath(agentsDir, name);
					if (!destPath) continue;
					writeFileSync(destPath, content);
					identityCount++;
				}

				const agentYaml = fileMap.get("agent.yaml");
				if (typeof agentYaml === "string") {
					const destination = resolveImportPath(agentsDir, "agent.yaml");
					if (!destination) throw new Error("Unsafe agent.yaml destination");
					writeFileSync(destination, agentYaml);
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
			} catch (error) {
				spinner.fail("Import partial: database committed; identity or skill file write failed");
				console.error(chalk.red(`  ${error instanceof Error ? error.message : String(error)}`));
				process.exitCode = 1;
			}
		});
}

const MAX_INPUT_BYTES = 16 * 1024 * 1024;

async function openHost(
	deps: PortableDeps,
	access: "read" | "write",
	online: "prefer" | "refuse",
): Promise<OfflineCoreHost> {
	return deps.openOfflineCoreHost({
		workspace: deps.AGENTS_DIR,
		principal: portablePrincipal,
		access,
		online,
		now: new Date().toISOString(),
		networkFilesystem: resolveSqliteJournalConfig({
			directory: dirname(resolveWorkspaceLayout(deps.AGENTS_DIR).database),
		}).networkFilesystem,
	});
}

function loadJsonMap(path: string): Map<string, string> {
	if (statSync(path).size > MAX_INPUT_BYTES) throw new Error("Bundle input exceeds 16 MiB");
	const raw = readFileSync(path, "utf-8");
	if (Buffer.byteLength(raw) > MAX_INPUT_BYTES) throw new Error("Bundle input exceeds 16 MiB");
	const obj: unknown = JSON.parse(raw);
	if (typeof obj !== "object" || obj === null || Array.isArray(obj)) throw new Error("Bundle must be a file map");
	const files = new Map<string, string>();
	for (const [key, value] of Object.entries(obj)) {
		if (typeof value !== "string") throw new Error("Bundle files must contain text");
		files.set(key, value);
	}
	return files;
}

function loadDirMap(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const budget = { bytes: 0 };
	loadDirRecursive(dir, "", out, budget, 0);
	return out;
}

function loadDirRecursive(
	dir: string,
	prefix: string,
	out: Map<string, string>,
	budget: { bytes: number },
	depth: number,
): void {
	if (depth > 64) throw new Error("Bundle directory nesting exceeds limit");
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isSymbolicLink()) throw new Error("Bundle contains a symbolic link");
		const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			loadDirRecursive(fullPath, relPath, out, budget, depth + 1);
			continue;
		}
		budget.bytes += statSync(fullPath).size;
		if (budget.bytes > MAX_INPUT_BYTES || out.size >= 10000) throw new Error("Bundle input exceeds native limits");
		const content = readFileSync(fullPath, "utf-8");
		if (Buffer.byteLength(content) > MAX_INPUT_BYTES) throw new Error("Bundle input exceeds native limits");
		out.set(relPath, content);
	}
}
