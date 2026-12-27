import { spawnHidden as spawn } from "@signet/core";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { getSkillsRunnerCommand, resolvePrimaryPackageManager } from "@signet/core";
import chalk from "chalk";
import type { Command } from "commander";
import ora from "ora";
import type { DaemonFetchResult } from "../lib/daemon.js";

interface SkillMeta {
	name: string;
	description?: string;
	version?: string;
	author?: string;
	user_invocable?: boolean;
	arg_hint?: string;
}

interface SkillDeps {
	readonly AGENTS_DIR: string;
	readonly SKILLS_DIR: string;
	readonly fetchFromDaemon: <T>(path: string, opts?: RequestInit & { timeout?: number }) => Promise<T | null>;
	readonly fetchDaemonResult: <T>(
		path: string,
		opts?: RequestInit & { timeout?: number },
	) => Promise<DaemonFetchResult<T>>;
	readonly isDaemonRunning: () => Promise<boolean>;
}

function parseFrontmatter(content: string): SkillMeta {
	const match = content.match(/^---\n([\s\S]*?)\n---/);
	if (!match) return { name: "" };
	const fm = match[1];
	const get = (key: string) => {
		const found = fm.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
		return found ? found[1].trim().replace(/^["']|["']$/g, "") : "";
	};
	return {
		name: get("name"),
		description: get("description") || undefined,
		version: get("version") || undefined,
		author: get("author") || undefined,
		user_invocable: /^user_invocable:\s*true$/m.test(fm),
		arg_hint: get("arg_hint") || undefined,
	};
}

function listLocalSkills(root: string): Array<SkillMeta & { dirName: string }> {
	if (!existsSync(root)) return [];
	return readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.flatMap((entry) => {
			const path = join(root, entry.name, "SKILL.md");
			if (!existsSync(path)) return [];
			try {
				return [{ ...parseFrontmatter(readFileSync(path, "utf-8")), dirName: entry.name }];
			} catch {
				return [];
			}
		});
}

interface CatalogSearch {
	readonly results: ReadonlyArray<{
		readonly name: string;
		readonly fullName: string;
		readonly provider: "signet" | "skills.sh" | "clawhub";
		readonly description: string;
		readonly installed: boolean;
	}>;
	readonly unavailable?: readonly string[];
}

const CATALOG_SEARCH_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 75_000;
const REPOSITORY_SKILL_ID = /^[\w-]+\/[\w.-]+@[\w\-./]+$/;
const BARE_NAME = /^(?!\.{1,2}$)[\w.-]+$/;

export function registerSkillCommands(program: Command, deps: SkillDeps): void {
	const skillCmd = program.command("skill").description("Manage agent skills");

	skillCmd
		.command("list")
		.description("Show installed skills")
		.action(async () => {
			const data = await deps.fetchFromDaemon<{ skills: Array<SkillMeta & { name: string }> }>("/api/skills");
			const skills =
				data?.skills ?? listLocalSkills(deps.SKILLS_DIR).map((skill) => ({ ...skill, name: skill.dirName }));
			if (skills.length === 0) {
				console.log(chalk.dim(`  No skills installed at ${deps.SKILLS_DIR}`));
				console.log(chalk.dim("  Run `signet skill search <query>` to find skills"));
				return;
			}
			console.log(chalk.bold(`  Installed skills (${skills.length}):\n`));
			const width = Math.max(...skills.map((skill) => skill.name.length), 12);
			for (const skill of skills) {
				const name = skill.name.padEnd(width);
				const desc = skill.description ? chalk.dim(skill.description) : "";
				const ver = skill.version ? chalk.dim(` v${skill.version}`) : "";
				console.log(`    ${chalk.cyan(name)}  ${desc}${ver}`);
			}
			console.log();
		});

	skillCmd
		.command("install <source>")
		.description("Install a skill from owner/repo or an id from skill search")
		.action(async (name: string) => {
			if (BARE_NAME.test(name)) {
				console.error(chalk.red(`  '${name}' is not a skill source`));
				console.error(chalk.dim("  Use owner/repo or an id from: signet skill search <query>"));
				process.exitCode = 1;
				return;
			}
			const spinner = ora(`Installing ${chalk.cyan(name)}...`).start();
			if (await deps.isDaemonRunning()) {
				const result = await deps.fetchDaemonResult<{ success: boolean }>("/api/skills/install", {
					method: "POST",
					timeout: INSTALL_TIMEOUT_MS,
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(
						name.includes("@") ? { name: name.slice(name.lastIndexOf("@") + 1), source: name } : { name },
					),
				});
				if (result.ok) {
					spinner.succeed(`Installed ${chalk.cyan(name)} to ${deps.SKILLS_DIR}`);
					return;
				}
				process.exitCode = 1;
				if (result.ok === false && result.reason === "timeout") {
					spinner.warn(`Stopped waiting for ${name}; the result is unknown`);
					console.error(chalk.dim("  The daemon may still finish. Check: signet skill list"));
					return;
				}
				spinner.fail(`Failed to install ${name}`);
				if (result.ok === false && result.error) {
					console.error(chalk.dim(`  ${result.error}`));
					return;
				}
				console.log(chalk.dim("\n  Tip: provide full GitHub path: signet skill install owner/repo"));
				return;
			}

			const pm = resolvePrimaryPackageManager({ agentsDir: deps.AGENTS_DIR, env: process.env });
			const cmd = getSkillsRunnerCommand(pm.family, ["add", name, "--global", "--yes"]);
			spinner.text = `Installing ${chalk.cyan(name)} (daemon offline, running ${cmd.command} skills)...`;
			if (pm.source === "fallback") console.log(chalk.dim(`  ${pm.reason}`));
			await new Promise<void>((resolve) => {
				const proc = spawn(cmd.command, cmd.args, {
					stdio: ["ignore", "pipe", "pipe"],
					env: { ...process.env },
				});
				let stderr = "";
				proc.stderr.on("data", (buf: Buffer) => {
					stderr += buf.toString();
				});
				proc.on("close", (code) => {
					if (code === 0) {
						spinner.succeed(`Installed ${chalk.cyan(name)}`);
					} else {
						process.exitCode = 1;
						spinner.fail(`Failed to install ${name}`);
						if (stderr) console.error(chalk.dim(`  ${stderr.trim()}`));
						console.log(chalk.dim("\n  Tip: provide full GitHub path: signet skill install owner/repo"));
					}
					resolve();
				});
				proc.on("error", () => {
					process.exitCode = 1;
					spinner.fail(`${cmd.command} is not available`);
					resolve();
				});
			});
		});

	skillCmd
		.command("uninstall <name>")
		.alias("remove")
		.description("Remove an installed skill")
		.action(async (name: string) => {
			const dir = join(deps.SKILLS_DIR, name);
			if (!existsSync(dir)) {
				console.log(chalk.yellow(`  Skill '${name}' is not installed`));
				return;
			}

			const spinner = ora(`Removing ${chalk.cyan(name)}...`).start();
			if (await deps.isDaemonRunning()) {
				const result = await deps.fetchFromDaemon<{ success: boolean; error?: string }>(
					`/api/skills/${encodeURIComponent(name)}`,
					{ method: "DELETE" },
				);
				if (result?.success) {
					spinner.succeed(`Removed ${chalk.cyan(name)}`);
					return;
				}
				spinner.fail(`Failed to remove ${name}`);
				if (result?.error) console.error(chalk.dim(`  ${result.error}`));
				return;
			}

			try {
				const { rmSync } = await import("node:fs");
				rmSync(dir, { recursive: true, force: true });
				spinner.succeed(`Removed ${chalk.cyan(name)}`);
			} catch (err) {
				spinner.fail(`Failed to remove ${name}`);
				console.error(chalk.dim(`  ${err instanceof Error ? err.message : "Unknown error"}`));
			}
		});

	skillCmd
		.command("search <query>")
		.description("Search the skills catalog: bundled Signet skills, skills.sh and ClawHub")
		.action(async (query: string) => {
			const local = listLocalSkills(deps.SKILLS_DIR).filter((skill) => {
				const q = query.toLowerCase();
				return (
					skill.dirName.includes(q) ||
					(skill.name ?? "").toLowerCase().includes(q) ||
					(skill.description ?? "").toLowerCase().includes(q)
				);
			});

			const spinner = ora(`Searching the skills catalog for "${query}"...`).start();
			const catalog = await deps.fetchFromDaemon<CatalogSearch>(`/api/skills/search?q=${encodeURIComponent(query)}`, {
				timeout: CATALOG_SEARCH_TIMEOUT_MS,
			});
			spinner.stop();

			if (local.length > 0) {
				console.log(chalk.bold(`  Installed matching "${query}":\n`));
				for (const skill of local) {
					const desc = skill.description ? chalk.dim(` — ${skill.description}`) : "";
					console.log(`    ${chalk.green("✓")} ${chalk.cyan(skill.dirName)}${desc}`);
				}
				console.log();
			}

			if (!catalog) {
				console.log(chalk.yellow("  The skills catalog is not reachable. Check the daemon with `signet status`."));
				return;
			}

			if (catalog.results.length > 0) {
				console.log(chalk.bold("  Skills catalog:\n"));
				let installable = false;
				for (const skill of catalog.results) {
					const mark = skill.installed ? chalk.green("✓ ") : "  ";
					const desc = skill.description ? chalk.dim(` — ${skill.description}`) : "";
					const id = skill.provider === "signet" ? `${skill.fullName}@${skill.name}` : skill.fullName;
					console.log(`  ${mark}${chalk.cyan(skill.name)}${desc}`);
					const offered = skill.provider !== "skills.sh" || REPOSITORY_SKILL_ID.test(id);
					installable ||= offered;
					console.log(`       ${chalk.dim(offered ? id : `${id} (not installable with signet skill install)`)}`);
				}
				console.log();
				if (installable) console.log(chalk.dim("  Install with: signet skill install <id>"));
			}

			const unavailable = catalog.unavailable ?? [];
			if (unavailable.length > 0) {
				console.log(
					chalk.yellow(
						`  Partial result: ${unavailable.join(" and ")} could not be reached; results may be incomplete or out of date`,
					),
				);
			} else if (catalog.results.length === 0) {
				console.log(chalk.dim(`  No skills in the catalog match "${query}"`));
			}
		});

	skillCmd
		.command("show <name>")
		.description("Display SKILL.md content for an installed skill")
		.action(async (name: string) => {
			const data = await deps.fetchFromDaemon<{ content?: string; error?: string }>(
				`/api/skills/${encodeURIComponent(name)}`,
			);
			if (data?.content) {
				console.log(data.content);
				return;
			}
			const path = join(deps.SKILLS_DIR, name, "SKILL.md");
			if (!existsSync(path)) {
				console.log(chalk.red(`  Skill '${name}' is not installed`));
				console.log(chalk.dim(`  Run: signet skill search ${name}`));
				return;
			}
			console.log(readFileSync(path, "utf-8"));
		});
}
