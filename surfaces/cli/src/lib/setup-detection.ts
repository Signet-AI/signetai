import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MuseCodeConnector } from "@signet/connector-muse-code";
import { hasOhMyPiSetup } from "@signet/connector-oh-my-pi";
import { hasPiSetup } from "@signet/connector-pi";
import { resolveHome as resolveClaudeHome } from "@signet/connector-claude-code";
import { resolveHome as resolveCodexHome } from "@signet/connector-codex";
import { resolveHome as resolveForgeHome } from "@signet/connector-forge";
import { resolveHome as resolveGeminiHome } from "@signet/connector-gemini";
import { resolveHome as resolveKimiHome } from "@signet/connector-kimi";
import { resolveHome as resolveOpenCodeHome } from "@signet/connector-opencode";
import { resolveRepo as resolveHermesRepo } from "@signet/connector-hermes-agent";
import { IDENTITY_FILES, resolveWorkspaceLayout } from "@signet/core";

export interface SetupDetection {
	basePath: string;
	agentsDir: boolean;
	agentYaml: boolean;
	agentsMd: boolean;
	configYaml: boolean;
	memoryDb: boolean;
	identityFiles: string[];
	hasMemoryDir: boolean;
	memoryLogCount: number;
	hasClawdhub: boolean;
	hasClaudeSkills: boolean;
	harnesses: {
		claudeCode: boolean;
		openclaw: boolean;
		opencode: boolean;
		forge: boolean;
		codex: boolean;
		kimi: boolean;
		museCode: boolean;
		ohMyPi: boolean;
		pi: boolean;
		hermesAgent: boolean;
		gemini: boolean;
	};
}

function isBinaryOnPath(bin: string): boolean {
	const separator = process.platform === "win32" ? ";" : ":";
	return (process.env.PATH ?? "")
		.split(separator)
		.some((directory) => directory.length > 0 && existsSync(join(directory, bin)));
}
export function detectExistingSetup(basePath: string): SetupDetection {
	const identityFileNames = Object.values(IDENTITY_FILES).map((spec) => spec.path);

	const foundFiles: string[] = [];
	for (const fileName of identityFileNames) {
		if (existsSync(join(basePath, fileName))) {
			foundFiles.push(fileName);
		}
	}

	const layout = resolveWorkspaceLayout(basePath);
	const memoryDir = layout.data;
	let memoryLogCount = 0;
	if (existsSync(memoryDir)) {
		try {
			const files = readdirSync(memoryDir);
			memoryLogCount = files.filter(
				(fileName: string) => fileName.endsWith(".md") && !fileName.startsWith("TEMPLATE"),
			).length;
		} catch {}
	}

	const home = process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || homedir();
	return {
		basePath,
		agentsDir: existsSync(basePath),
		agentYaml: existsSync(join(basePath, "agent.yaml")),
		agentsMd: existsSync(join(basePath, "AGENTS.md")),
		configYaml: existsSync(join(basePath, "config.yaml")),
		memoryDb: existsSync(layout.database),
		identityFiles: foundFiles,
		hasMemoryDir: existsSync(memoryDir),
		memoryLogCount,
		hasClawdhub: existsSync(join(basePath, ".clawdhub", "lock.json")),
		hasClaudeSkills: existsSync(join(resolveClaudeHome(), "skills")),
		harnesses: {
			claudeCode: existsSync(join(resolveClaudeHome(), "settings.json")),
			openclaw:
				existsSync(join(home, ".openclaw", "openclaw.json")) || existsSync(join(home, ".clawdbot", "clawdbot.json")),
			opencode: existsSync(join(resolveOpenCodeHome(), "config.json")),
			forge:
				existsSync(join(resolveForgeHome(), ".mcp.json")) || existsSync(join(resolveForgeHome(), ".forge.toml")),
			codex:
				existsSync(join(resolveCodexHome(), "config.toml")) ||
				existsSync(join(home, ".config", "signet", "bin", "codex")),
			kimi:
				existsSync(join(resolveKimiHome(), "config.toml")) || isBinaryOnPath("kimi"),
			museCode: new MuseCodeConnector().isDetected() || isBinaryOnPath("muse"),
			ohMyPi: hasOhMyPiSetup(),
			pi: hasPiSetup(),
			hermesAgent: resolveHermesRepo() !== null,
			gemini: existsSync(join(resolveGeminiHome(), "settings.json")),
		},
	};
}
