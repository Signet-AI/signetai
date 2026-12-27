import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { OpenClawConnector } from "@signet/connector-openclaw";
import type { WorkspaceSourceRepoSyncResult } from "@signet/core";
import chalk from "chalk";

interface SkillSync {
	readonly installed: readonly string[];
	readonly updated: readonly string[];
	readonly skipped: readonly string[];
}

interface SyncState {
	readonly status: "updated" | "current" | "skipped" | "error";
	readonly message: string;
}

interface Deps {
	readonly agentsDir: string;
	readonly configureHarnessHooks: (
		harness: string,
		basePath: string,
		options?: { openclawRuntimePath?: "plugin" | "legacy" },
	) => Promise<void>;
	readonly connectedHarnesses: () => Promise<readonly string[]>;
	readonly detectedHarnesses: () => Promise<readonly string[]>;
	readonly getSkillsSourceDir: () => string;
	readonly getTemplatesDir: () => string;
	readonly signetLogo: () => string;
	readonly syncBuiltinSkills: (skillsSourceDir: string, basePath: string) => SkillSync;
	readonly syncNativeEmbeddingModel: (basePath: string) => Promise<SyncState>;
	readonly syncWorkspaceSourceRepo: (basePath: string) => Promise<WorkspaceSourceRepoSyncResult>;
}

export async function syncTemplates(deps: Deps): Promise<void> {
	console.log(deps.signetLogo());
	const basePath = deps.agentsDir;

	if (!existsSync(basePath)) {
		console.log(chalk.red("  No Signet installation found. Run: signet setup"));
		return;
	}

	console.log(chalk.bold("  Syncing template files...\n"));

	let synced = 0;
	if (installGitignore(deps.getTemplatesDir(), basePath)) {
		console.log(chalk.green("  ✓ .gitignore"));
		synced += 1;
	}
	synced += await syncSourceRepo(basePath, deps);
	synced += syncSkills(basePath, deps);
	synced += await syncNative(basePath, deps);
	synced += await syncHarnessHooks(basePath, deps);

	if (synced === 0) {
		console.log(chalk.dim("  All built-in templates are up to date"));
	}

	console.log();
	console.log(chalk.green("  Done!"));
}

export function installGitignore(templatesDir: string, basePath: string): boolean {
	try {
		copyFileSync(join(templatesDir, "gitignore.template"), join(basePath, ".gitignore"), constants.COPYFILE_EXCL);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "EEXIST" || error.code === "ENOENT")) return false;
		throw error;
	}
}

export function copyDirRecursive(src: string, dest: string): void {
	mkdirSync(dest, { recursive: true });
	const entries = readdirSync(src, { withFileTypes: true });

	for (const entry of entries) {
		const srcPath = join(src, entry.name);
		const destPath = join(dest, entry.name);

		if (entry.isDirectory()) {
			copyDirRecursive(srcPath, destPath);
		} else {
			copyFileSync(srcPath, destPath);
		}
	}
}

function isBuiltinSkillDir(skillDir: string): boolean {
	const skillMdPath = join(skillDir, "SKILL.md");
	if (!existsSync(skillMdPath)) {
		return false;
	}

	try {
		const content = readFileSync(skillMdPath, "utf-8");
		const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
		if (!frontmatter) {
			return false;
		}

		return /^builtin:\s*true$/m.test(frontmatter[1]);
	} catch {
		return false;
	}
}

export function syncBuiltinSkills(skillsSourceDir: string, basePath: string): SkillSync {
	const skillsDest = join(basePath, "skills");
	const result = {
		installed: [] as string[],
		updated: [] as string[],
		skipped: [] as string[],
	};

	if (!existsSync(skillsSourceDir)) {
		return result;
	}

	mkdirSync(skillsDest, { recursive: true });

	const entries = readdirSync(skillsSourceDir, { withFileTypes: true }).filter((d) => d.isDirectory());

	for (const entry of entries) {
		const src = join(skillsSourceDir, entry.name);
		const dest = join(skillsDest, entry.name);
		const sourceIsBuiltin = isBuiltinSkillDir(src);

		if (!existsSync(dest)) {
			copyDirRecursive(src, dest);
			result.installed.push(entry.name);
			continue;
		}

		try {
			const destStat = lstatSync(dest);
			if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
				result.skipped.push(entry.name);
				continue;
			}
		} catch {
			result.skipped.push(entry.name);
			continue;
		}

		if (!sourceIsBuiltin && !isBuiltinSkillDir(dest)) {
			result.skipped.push(entry.name);
			continue;
		}

		copyDirRecursive(src, dest);
		result.updated.push(entry.name);
	}

	return result;
}

function syncSkills(basePath: string, deps: Deps): number {
	const result = deps.syncBuiltinSkills(deps.getSkillsSourceDir(), basePath);
	for (const skill of result.installed) {
		console.log(chalk.green(`  ✓ skills/${skill} (installed)`));
	}
	for (const skill of result.updated) {
		console.log(chalk.green(`  ✓ skills/${skill} (updated)`));
	}
	return result.installed.length + result.updated.length;
}

async function syncSourceRepo(basePath: string, deps: Deps): Promise<number> {
	const result = await deps.syncWorkspaceSourceRepo(basePath);
	if (result.status === "cloned" || result.status === "pulled") {
		console.log(chalk.green(`  ✓ ${result.message}`));
		return 1;
	}
	if (result.status === "fetched") {
		console.log(chalk.dim(`  ${result.message}`));
		return 0;
	}
	if (result.status === "error") {
		console.log(chalk.yellow(`  ⚠ ${result.message}`));
		return 0;
	}
	if (result.status === "skipped") {
		console.log(chalk.dim(`  ${result.message}`));
		return 0;
	}
	return 0;
}

async function syncNative(basePath: string, deps: Deps): Promise<number> {
	const native = await deps.syncNativeEmbeddingModel(basePath);
	if (native.status === "updated") {
		console.log(chalk.green(`  ✓ native embedding model warmed (${native.message})`));
		return 1;
	}
	if (native.status === "current") {
		console.log(chalk.dim("  native embedding model is ready"));
		return 0;
	}
	if (native.status === "skipped") {
		console.log(chalk.dim(`  native embedding warmup skipped: ${native.message}`));
		return 0;
	}

	console.log(chalk.yellow(`  ⚠ native embedding warmup failed: ${native.message}`));
	return 0;
}

async function syncHarnessHooks(basePath: string, deps: Deps): Promise<number> {
	let synced = 0;
	const harnesses = await deps.connectedHarnesses();
	const unconnected = (await deps.detectedHarnesses()).filter((harness) => !harnesses.includes(harness));
	if (unconnected.length > 0) {
		console.log(chalk.dim(`  Detected but not connected: ${unconnected.join(", ")} (run signet connect <harness>)`));
	}

	if (harnesses.length === 0) {
		console.log(chalk.dim("  No connected harnesses; skipping hook re-registration"));
		return 0;
	}

	for (const harness of harnesses) {
		try {
			let runtimePath: "plugin" | "legacy" | undefined;
			if (harness === "openclaw") {
				const state = new OpenClawConnector().getRuntimeState();
				if (state === "legacy") {
					runtimePath = "plugin";
					console.log(
						chalk.yellow(
							"  ↺ OpenClaw legacy-only config detected, migrating to the plugin runtime path for full lifecycle capture",
						),
					);
				}
			}

			await deps.configureHarnessHooks(
				harness,
				basePath,
				runtimePath ? { openclawRuntimePath: runtimePath } : undefined,
			);
			console.log(chalk.green(`  ✓ hooks re-registered for ${harness}`));
			synced += 1;
		} catch (error) {
			console.log(
				chalk.yellow(
					`  ⚠ hooks re-registration failed for ${harness}: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
		}
	}
	return synced;
}
