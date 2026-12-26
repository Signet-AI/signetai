import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { resolveHome as resolveClaudeHome } from "@signet/connector-claude-code";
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
	};
}
