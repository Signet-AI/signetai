import { afterEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_CONFIG_VERSION } from "@signet/core";
import { DEFAULT_HOOKS_CONFIG, loadHooksConfig } from "../http/hooks/config";
import { loadMemoryConfig } from "./memory-config";
import { migrateAgentConfig, readStartupConfig } from "./migration";

const VERSION_LINE = new RegExp(`^configVersion: ${CURRENT_CONFIG_VERSION}$`, "m");

function setupDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "signet-config-migration-"));
	mkdirSync(join(dir, "memory"), { recursive: true });
	return dir;
}

afterEach(() => {});

describe("migrateInferenceProviders (#947)", () => {
	it("rewrites folded harness executors to acpx with the mapped agent", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`# leading comment
inference:
  targets:
    opus:           # claude target
      executor: claude-code
      account: claude-dot
      models:
        default:
          model: opus-4.6
    codex-target:
      executor: codex
      models:
        default:
          model: gpt-5
    oc:
      executor: opencode
      models:
        default:
          model: x
    kimi-target:
      executor: kimi
      models:
        default:
          model: kimi-k2.5
    sonnet:          # direct API, must be untouched
      executor: anthropic
      models:
        default:
          model: claude-sonnet-4
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("executor: acpx");
			expect(after).not.toContain("executor: claude-code");
			expect(after).not.toContain("executor: codex");
			expect(after).not.toContain("executor: opencode");
			expect(after).toMatch(/acpx:\s*\n\s*agent: claude\b/);
			expect(after).toMatch(/agent: codex\b/);
			expect(after).toMatch(/agent: opencode\b/);
			expect(after).toMatch(/agent: kimi\b/);
			expect(after).toContain("executor: anthropic");
			expect(after).toContain("# leading comment");
			expect(after).toContain("# claude target");
			expect(after).toMatch(VERSION_LINE);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not insert a duplicate acpx block if one already exists", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  targets:
    opus:
      executor: claude-code
      acpx:
        agent: claude   # user already configured
      models:
        default:
          model: opus
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("executor: acpx");
			expect(after.match(/acpx:/g)).toHaveLength(1);
			expect(after).toMatch(/agent: claude.*user already configured/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("compiles legacy provider fields and leaves the command executor for the parser", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    extraction:
      provider: claude-code
      model: opus
inference:
  targets:
    custom:
      executor: command
      command:
        bin: ./my-script
      models:
        default:
          model: x
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("executor: command");
			expect(after).not.toContain("provider: claude-code");
			expect(after).toMatch(/agent: claude\b/);
			expect(after).toMatch(VERSION_LINE);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("is idempotent — a second run is a no-op", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  targets:
    opus:
      executor: claude-code
      models:
        default:
          model: opus
`,
			);
			await migrateAgentConfig(dir);
			const after1 = readFileSync(join(dir, "agent.yaml"), "utf-8");
			await migrateAgentConfig(dir);
			const after2 = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after2).toBe(after1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("compiles a nested legacy Kimi provider into the ACPX registry", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    extraction:
      provider: kimi
      model: kimi-k2.5
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toMatch(/executor: acpx/);
			expect(after).toMatch(/agent: kimi/);
			expect(after).toMatch(/model: kimi-k2\.5/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("skips when there is no agent.yaml", async () => {
		const dir = setupDir();
		await migrateAgentConfig(dir);
	});

	it("refuses an unparseable file", async () => {
		const dir = setupDir();
		try {
			writeFileSync(join(dir, "agent.yaml"), "inference:\n  [unterminated");
			await expect(migrateAgentConfig(dir)).rejects.toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("migrateEmbeddingBaseUrl (#1264)", () => {
	it("rewrites dashboard baseUrl to the daemon's canonical base_url", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`# preserve operator context
embedding:
  provider: ollama
  baseUrl: http://192.168.1.10:11434
  endpoint: http://127.0.0.1:11434
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("base_url: http://192.168.1.10:11434");
			expect(after).not.toContain("baseUrl:");
			expect(after).not.toContain("endpoint:");
			expect(after).toContain("# preserve operator context");
			expect(after).toMatch(VERSION_LINE);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps the canonical value when both endpoint spellings conflict", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`embedding:
  provider: ollama
  base_url: http://127.0.0.1:11434
  baseUrl: http://192.168.1.10:11434
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("base_url: http://127.0.0.1:11434");
			expect(after).not.toContain("baseUrl:");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("leaves retired memory.embeddings configuration for validation", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  embeddings:
    provider: ollama
    baseUrl: http://192.168.1.10:11434
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("memory:");
			expect(after).toContain("embeddings:");
			expect(after).toContain("baseUrl: http://192.168.1.10:11434");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("is idempotent after stamping config version 8", async () => {
		const dir = setupDir();
		try {
			writeFileSync(join(dir, "agent.yaml"), "embedding:\n  baseUrl: http://192.168.1.10:11434\n");
			await migrateAgentConfig(dir);
			const after1 = readFileSync(join(dir, "agent.yaml"), "utf-8");
			await migrateAgentConfig(dir);
			expect(readFileSync(join(dir, "agent.yaml"), "utf-8")).toBe(after1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("migrateAgentConfig document runner", () => {
	async function migrate(text: string): Promise<{ readonly dir: string; readonly after: string }> {
		const dir = setupDir();
		writeFileSync(join(dir, "agent.yaml"), text);
		await migrateAgentConfig(dir);
		return { dir, after: readFileSync(join(dir, "agent.yaml"), "utf-8") };
	}

	it("flips only the exact legacy default paths (#2168)", async () => {
		const { dir, after } = await migrate(
			"memory:\n  pipelineV2:\n    graph:\n      enabled: true\n    reranker:\n      enabled: true\n    autonomous:\n      enabled: false\n    hints:\n      enabled: false\n  dreaming:\n    enabled: false\n",
		);
		try {
			const config = loadMemoryConfig(dir);
			expect(config.pipelineV2.autonomous.enabled).toBe(true);
			expect(config.pipelineV2.hints.enabled).toBe(false);
			expect(config.dreaming.enabled).toBe(false);
			expect(after).toMatch(VERSION_LINE);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("replaces an old configVersion instead of adding a duplicate key (#2387)", async () => {
		for (const text of [
			"configVersion: 1\nagent:\n  name: test\n",
			"configVersion: 2\nconfigVersion: 1\nagent:\n  name: test\n",
		]) {
			const { dir, after } = await migrate(text);
			try {
				expect(after.match(/^configVersion:/gm)).toHaveLength(1);
				expect(after).toMatch(VERSION_LINE);
				expect(() => loadMemoryConfig(dir)).not.toThrow();
				expect(readFileSync(join(dir, "agent.yaml.v1.bak"), "utf-8")).toBe(text);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	it("validates the migrated text at startup without writing it (#2639)", () => {
		const dir = setupDir();
		const file = join(dir, "agent.yaml");
		try {
			for (const [text, network] of [
				["configVersion: 2\nconfigVersion: 1\nnetwork:\n  mode: tailscale\n", "tailscale"],
				[`configVersion: ${CURRENT_CONFIG_VERSION}\n`, "localhost"],
			]) {
				writeFileSync(file, text);
				expect(readStartupConfig(dir).runtime.network).toBe(network);
				expect(readFileSync(file, "utf-8")).toBe(text);
			}
			writeFileSync(file, "configVersion: 1\nnetwork:\n  mode: nowhere\n");
			expect(() => readStartupConfig(dir)).toThrow("network.mode is invalid");
			writeFileSync(file, "memory: [\n");
			expect(() => readStartupConfig(dir)).toThrow("invalid YAML syntax");
			expect(readdirSync(dir).sort()).toEqual(["agent.yaml", "memory"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.skipIf(process.getuid?.() === 0)(
		"uses the original text when the migrated file cannot be saved (#2639)",
		async () => {
			const dir = setupDir();
			const target = join(dir, "elsewhere");
			const file = join(target, "agent.yaml");
			mkdirSync(target);
			symlinkSync(file, join(dir, "agent.yaml"));
			try {
				writeFileSync(file, "configVersion: 2\nconfigVersion: 1\n");
				chmodSync(target, 0o555);
				expect(() => readStartupConfig(dir)).toThrow("duplicate key");
				await expect(migrateAgentConfig(dir)).rejects.toThrow();
				writeFileSync(file, "network:\n  mode: tailscale\n");
				chmodSync(target, 0o555);
				expect(readStartupConfig(dir).runtime.network).toBe("tailscale");
			} finally {
				chmodSync(target, 0o755);
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it("leaves a current config untouched, including explicit disabled toggles", async () => {
		const text = `configVersion: ${CURRENT_CONFIG_VERSION}\nmemory:\n  pipelineV2:\n    graph:\n      enabled: false\n`;
		const { dir, after } = await migrate(text);
		try {
			expect(after).toBe(text);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("folds retired executors under the providers alias (#2376)", async () => {
		const { dir, after } = await migrate(
			"configVersion: 2\ninference:\n  providers:\n    old:\n      executor: codex\n      models:\n        default:\n          model: gpt-5\n",
		);
		try {
			expect(after).toContain("executor: acpx");
			expect(after).toMatch(/agent: codex\b/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses a retired config filename instead of migrating it (#2363)", async () => {
		const dir = setupDir();
		try {
			writeFileSync(join(dir, "AGENT.yaml"), "agent:\n  name: test\n");
			await expect(migrateAgentConfig(dir)).rejects.toThrow(/rename it to .*agent\.yaml/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")("keeps the file mode for the migrated file and its backup", async () => {
		const dir = setupDir();
		const file = join(dir, "agent.yaml");
		try {
			writeFileSync(file, "configVersion: 1\n");
			chmodSync(file, 0o600);
			await migrateAgentConfig(dir);
			expect([file, `${file}.v1.bak`].map((path) => statSync(path).mode & 0o777)).toEqual([0o600, 0o600]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("never overwrites an earlier backup or someone else's temporary file", async () => {
		const dir = setupDir();
		const file = join(dir, "agent.yaml");
		try {
			writeFileSync(`${file}.v1.bak`, "earlier backup\n");
			writeFileSync(`${file}.migration.tmp`, "not ours\n");
			writeFileSync(file, "configVersion: 1\nagent:\n  name: test\n");
			await migrateAgentConfig(dir);
			expect(readFileSync(`${file}.v1.bak`, "utf-8")).toBe("earlier backup\n");
			expect(readFileSync(`${file}.v1.1.bak`, "utf-8")).toBe("configVersion: 1\nagent:\n  name: test\n");
			expect(readFileSync(`${file}.migration.tmp`, "utf-8")).toBe("not ours\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")("treats a link at the backup name as taken", async () => {
		const text = "configVersion: 1\nagent:\n  name: test\n";
		for (const target of ["missing.bak", "agent.yaml"]) {
			const dir = setupDir();
			const file = join(dir, "agent.yaml");
			try {
				symlinkSync(target, `${file}.v1.bak`);
				writeFileSync(file, text);
				await migrateAgentConfig(dir);
				expect(readlinkSync(`${file}.v1.bak`)).toBe(target);
				expect(existsSync(join(dir, "missing.bak"))).toBe(false);
				expect(readFileSync(`${file}.v1.1.bak`, "utf-8")).toBe(text);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	it("leaves a partial backup from a stopped run and writes the next one", async () => {
		const dir = setupDir();
		const file = join(dir, "agent.yaml");
		const text = "configVersion: 1\nagent:\n  name: test\n";
		try {
			writeFileSync(`${file}.v1.bak`, text.slice(0, 10));
			writeFileSync(file, text);
			await migrateAgentConfig(dir);
			expect(readFileSync(`${file}.v1.bak`, "utf-8")).toBe(text.slice(0, 10));
			expect(readFileSync(`${file}.v1.1.bak`, "utf-8")).toBe(text);
			expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps CRLF line endings and long lines", async () => {
		const description = "word ".repeat(40).trim();
		const { dir, after } = await migrate(
			`configVersion: 1\r\n# note\r\nagent:\r\n  name: test\r\n  description: ${description}\r\n`,
		);
		try {
			expect(after).toBe(
				`configVersion: ${CURRENT_CONFIG_VERSION}\r\n# note\r\nagent:\r\n  name: test\r\n  description: ${description}\r\n`,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("moves a prompt budget that hooks used to fall back to", async () => {
		const guardrails = "memory:\n  pipelineV2:\n    guardrails:\n      contextBudgetChars: 2500\n";
		for (const [hooks, expected] of [
			["hooks:\n  sessionStart:\n    recallLimit: 5\n", 2500],
			["hooks:\n  userPromptSubmit:\n    recallLimit: 5\n", 2500],
			["hooks:\n  userPromptSubmit:\n    maxInjectChars: 900\n", 900],
			["hooks:\n  userPromptSubmit:\n    maxInjectChars: null\n", 2500],
			["", DEFAULT_HOOKS_CONFIG.userPromptSubmit.maxInjectChars],
		] as const) {
			const { dir, after } = await migrate(`configVersion: 9\n${guardrails}${hooks}`);
			try {
				expect(loadHooksConfig(dir).userPromptSubmit.maxInjectChars, hooks).toBe(expected);
				expect(after.includes("contextBudgetChars"), hooks).toBe(expected !== 2500);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	it("names a YAML error by place and never repeats the file (#2689)", async () => {
		const dir = setupDir();
		const file = join(dir, "agent.yaml");
		try {
			for (const [text, problem] of [
				["agent:\n  hunter2: 1\n  hunter2: 2\n", "duplicate key at line 3, column 3"],
				["agent:\n  key: @hunter2\n", "bad scalar start at line 2, column 8"],
				["agent:\n  key: *hunter2\n", "unresolved alias at line 2, column 8"],
			] as const) {
				writeFileSync(file, text);
				const message = `${file}: invalid YAML syntax: ${problem}`;
				await expect(migrateAgentConfig(dir)).rejects.toThrow(new Error(message));
				expect(() => loadMemoryConfig(dir)).toThrow(message);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects duplicate non-version keys without rewriting the file", async () => {
		for (const [text, place] of [
			["configVersion: 8\nagent:\n  name: a\nagent:\n  name: b\n", "line 4, column 1"],
			[
				"configVersion: 1\nconfigVersion: 2\nmemory:\n  pipelineV2:\n    enabled: true\n    enabled: false\n",
				"line 6, column 5",
			],
		] as const) {
			const dir = setupDir();
			try {
				writeFileSync(join(dir, "agent.yaml"), text);
				await expect(migrateAgentConfig(dir)).rejects.toThrow(
					`${join(dir, "agent.yaml")}: invalid YAML syntax: duplicate key at ${place}`,
				);
				expect(readFileSync(join(dir, "agent.yaml"), "utf-8")).toBe(text);
				expect(readdirSync(dir).filter((name) => name.includes(".bak") || name.includes(".tmp"))).toEqual([]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});
});
