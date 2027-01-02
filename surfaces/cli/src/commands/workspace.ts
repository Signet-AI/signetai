import { input, isPromptCanceled, select } from "../lib/prompts.js";
import chalk from "chalk";
import type { Command } from "commander";
import ora from "ora";
import {
	chooseWorkspaceCandidate,
	getWorkspaceStatus,
	listWorkspaceCandidates,
	setWorkspacePath,
} from "../features/workspace.js";
import type { WorkspaceMoveStep } from "../features/workspace-move.js";
import { normalizeWorkspacePath } from "../lib/workspace.js";

interface WorkspaceDeps {
	readonly signetLogo: () => string;
}

const STEP_TEXT: Readonly<Record<WorkspaceMoveStep, string>> = {
	locked: "Preparing the copy...",
	staged: "Carrying over secrets...",
	secrets: "Copying files...",
	files: "Copying the database...",
	database: "Finishing the copy...",
	renamed: "Selecting the new workspace...",
	selected: "Updating settings...",
};

export function registerWorkspaceCommands(program: Command, deps: WorkspaceDeps): void {
	const workspaceCmd = program.command("workspace").description("Manage the default Signet workspace location");

	workspaceCmd
		.command("status")
		.description("Show the effective workspace and where it comes from")
		.action(() => {
			console.log(deps.signetLogo());
			const status = getWorkspaceStatus();
			console.log(chalk.bold("  Workspace status\n"));
			console.log(chalk.dim(`  Active:  ${status.path}`));
			console.log(chalk.dim(`  State:   ${status.status}`));
			console.log(chalk.dim(`  Source:  ${status.source}`));
			console.log(chalk.dim(`  Config:  ${status.configPath}`));
			if (status.configuredPath) {
				console.log(chalk.dim(`  Stored:  ${status.configuredPath}`));
			}
			for (const reason of status.reasons) console.log(chalk.yellow(`  Note:    ${reason}`));
			console.log();
		});

	workspaceCmd
		.command("set [path]")
		.description("Move the Signet workspace to another path and select it")
		.option("--use-existing", "Select a workspace that already exists at the path, without copying", false)
		.option("--no-patch-openclaw", "Do not patch discovered OpenClaw-family configs")
		.action(async (path: string | undefined, options: { useExisting?: boolean; patchOpenclaw?: boolean }) => {
			console.log(deps.signetLogo());
			const status = getWorkspaceStatus();
			let spinner: ReturnType<typeof ora> | null = null;
			try {
				const target = path ? normalizeWorkspacePath(path) : await pickWorkspace(status.path);
				spinner = ora("Updating workspace...").start();
				const result = await setWorkspacePath(target, {
					currentPath: status.path,
					useExisting: options.useExisting === true,
					patchOpenClaw: options.patchOpenclaw !== false,
					move: {
						interactive: process.stdin.isTTY === true,
						onKeyringAuthorization: async () => {
							spinner?.stop();
							console.log(chalk.yellow("  The keychain asks for access to the key of your saved secrets."));
						},
						onStep: (step) => {
							if (spinner) spinner.text = STEP_TEXT[step];
						},
					},
				});
				spinner.succeed(result.migrated ? "Workspace moved" : "Workspace selected");
				console.log(chalk.dim(`  Previous: ${result.previousPath}`));
				console.log(chalk.dim(`  Selected: ${result.nextPath}`));
				console.log(chalk.dim(`  Config:   ${result.configPath}`));
				if (result.migrated) {
					console.log(chalk.dim(`  Copied:   ${result.copiedFiles} files`));
					if (result.removedUnfinishedCopy)
						console.log(chalk.dim("  An unfinished copy from an earlier attempt was removed."));
				}
				if (options.patchOpenclaw !== false) {
					console.log(chalk.dim(`  OpenClaw configs patched: ${result.patchedConfigs.length}`));
				}
				for (const note of result.notes) console.log(chalk.yellow(`  Note:     ${note}`));
				if (result.migrated) {
					console.log(`\n  The old workspace is still complete at ${result.previousPath}.`);
					console.log("  Its logs were not copied. Keep them somewhere else if you need them.\n\n  Next:");
					console.log("  1. signet daemon start");
					console.log("  2. signet sync, so that connected harnesses use the new path");
					console.log("  3. Check your memories and secrets");
					console.log(`  4. Delete ${result.previousPath}`);
				} else if (result.changed) {
					console.log("  Nothing was copied. Start the daemon to use this workspace: signet daemon start");
				}
				console.log();
			} catch (err) {
				if (isPromptCanceled(err)) throw err;
				if (spinner) {
					spinner.fail("Workspace update failed");
				}
				const msg = err instanceof Error ? err.message : String(err);
				console.error(chalk.red(`  Workspace update failed: ${msg}`));
				process.exit(1);
			}
		});
}

async function pickWorkspace(currentPath: string): Promise<string> {
	const fallback = chooseWorkspaceCandidate(currentPath);
	if (!process.stdout.isTTY) {
		throw new Error("workspace path is required in non-interactive mode");
	}

	const ranked = listWorkspaceCandidates(currentPath).slice(0, 8);
	if (ranked.length === 0) {
		return fallback;
	}

	const choices = ranked.map((candidate) => ({
		value: candidate.path,
		name: candidate.source === "detected" ? `${candidate.path} (detected)` : `${candidate.path} (preset)`,
	}));
	choices.push({ value: "__custom__", name: "Custom path..." });

	const picked = await select({
		message: "Select a workspace path:",
		choices,
		default: ranked[0].path,
	});
	if (picked !== "__custom__") {
		return picked;
	}

	const typed = await input({
		message: "Workspace path:",
		default: fallback,
	});
	return normalizeWorkspacePath(typed);
}
