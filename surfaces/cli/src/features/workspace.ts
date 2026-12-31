import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OpenClawConnector } from "@signet/connector-openclaw";
import { preflightWorkspace } from "@signet/core";
import { detectExistingSetup } from "../lib/setup-detection.js";
import {
	getWorkspaceConfigPath,
	normalizeWorkspacePath,
	resolveAgentsDir,
	writeConfiguredWorkspacePath,
} from "../lib/workspace.js";
import {
	type WorkspaceMoveOptions,
	type WorkspaceMoveResult,
	isCompleteWorkspace,
	moveWorkspace,
	withWorkspaceLock,
} from "./workspace-move.js";

export interface WorkspaceCandidate {
	readonly path: string;
	readonly source: "detected" | "preset";
	readonly score: number;
}

export interface WorkspaceSetOptions {
	readonly currentPath?: string;
	readonly useExisting?: boolean;
	readonly patchOpenClaw?: boolean;
	readonly env?: NodeJS.ProcessEnv;
	readonly move?: Omit<WorkspaceMoveOptions, "from" | "to" | "select">;
}

export interface WorkspaceSetResult {
	readonly previousPath: string;
	readonly nextPath: string;
	readonly changed: boolean;
	readonly migrated: boolean;
	readonly copiedFiles: number;
	readonly removedUnfinishedCopy: boolean;
	readonly patchedConfigs: readonly string[];
	readonly configPath: string;
	readonly notes: readonly string[];
}

const WORKSPACE_PRESETS = [
	join("~", ".openclaw", "workspace"),
	join("~", ".clawdbot", "workspace"),
	join("~", "clawd"),
	join("~", ".moltbot", "workspace"),
] as const;

export function getWorkspaceStatus(env: NodeJS.ProcessEnv = process.env): ReturnType<typeof preflightWorkspace> {
	return preflightWorkspace({ env });
}

export function listWorkspaceCandidates(currentPath: string): WorkspaceCandidate[] {
	const current = normalizeWorkspacePath(currentPath);
	const seen = new Set<string>([current]);
	const out: WorkspaceCandidate[] = [];

	const discovered = new OpenClawConnector().getDiscoveredWorkspacePaths();
	for (const raw of discovered) {
		const path = normalizeWorkspacePath(raw);
		if (seen.has(path)) {
			continue;
		}
		seen.add(path);
		out.push({
			path,
			source: "detected",
			score: scoreWorkspace(path),
		});
	}

	for (const raw of WORKSPACE_PRESETS) {
		const path = normalizeWorkspacePath(raw);
		if (seen.has(path)) {
			continue;
		}
		seen.add(path);
		out.push({
			path,
			source: "preset",
			score: scoreWorkspace(path),
		});
	}

	return out.sort((a, b) => b.score - a.score);
}

export function chooseWorkspaceCandidate(currentPath: string): string {
	const ranked = listWorkspaceCandidates(currentPath);
	if (ranked.length === 0) {
		return normalizeWorkspacePath(currentPath);
	}

	return ranked[0].path;
}

export async function setWorkspacePath(pathValue: string, opts: WorkspaceSetOptions = {}): Promise<WorkspaceSetResult> {
	const env = opts.env ?? process.env;
	const prev = opts.currentPath ? normalizeWorkspacePath(opts.currentPath) : resolveAgentsDir(env).path;
	const next = normalizeWorkspacePath(pathValue);
	const select = (): void => {
		writeConfiguredWorkspacePath(next, env);
	};
	let moved: WorkspaceMoveResult | undefined;
	const previousExists = existsSync(prev);
	if (opts.useExisting === true && !isCompleteWorkspace(next))
		throw new Error(
			`${next} is not a complete Signet workspace.${previousExists ? ` Without --use-existing, Signet copies ${prev} there.` : ""}`,
		);
	if (prev === next || !previousExists) {
		mkdirSync(next, { recursive: true });
		select();
	} else if (opts.useExisting === true) {
		withWorkspaceLock(prev, select);
	} else {
		moved = await moveWorkspace({ from: prev, to: next, select, ...opts.move });
	}

	const notes = (moved?.keptCopies ?? []).map(
		(path) => `${path} is an unfinished copy that was used as a workspace, or is in use. It was left alone.`,
	);
	let patchedConfigs: readonly string[] = [];
	if (opts.patchOpenClaw !== false)
		try {
			patchedConfigs = await new OpenClawConnector().configureWorkspace(next);
		} catch (error) {
			notes.push(
				`OpenClaw still uses its previous workspace path. Run this command again to retry: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	const active = resolveAgentsDir(env);
	if (active.path !== next)
		notes.push(
			`SIGNET_PATH or SIGNET_WORKSPACE still selects ${active.path} in this environment. Set it to ${next} or remove it, also where the daemon is started.`,
		);
	if (moved)
		for (const file of ["agent.yaml", "sources.json"])
			if (namesPath(join(next, file), prev))
				notes.push(`${file} contains paths in ${prev}. They still point there; change them before you delete it.`);

	return {
		previousPath: prev,
		nextPath: next,
		changed: prev !== next,
		migrated: moved !== undefined,
		copiedFiles: moved?.copiedFiles ?? 0,
		removedUnfinishedCopy: moved?.removedUnfinishedCopy ?? false,
		patchedConfigs,
		configPath: getWorkspaceConfigPath(env),
		notes,
	};
}

function namesPath(file: string, path: string): boolean {
	if (!existsSync(file)) return false;
	const content = readFileSync(file, "utf8");
	return [path, JSON.stringify(path).slice(1, -1)].some((text) =>
		content
			.split(text)
			.slice(1)
			.some((rest) => !/^[\w.-]/.test(rest)),
	);
}

function scoreWorkspace(path: string): number {
	const setup = detectExistingSetup(path);
	let score = 0;
	if (setup.memoryDb) score += 100;
	if (setup.agentYaml) score += 60;
	if (setup.identityFiles.length > 0) score += 40;
	if (setup.agentsDir) score += 10;
	return score;
}
