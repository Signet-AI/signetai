import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_CONFIG_VERSION } from "@signet/core";
import { migrateAgentConfig } from "./migration";
import { loadMemoryConfig, readRuntimeConfig } from "./memory-config";

const VERSION_LINE = new RegExp(`^configVersion: ${CURRENT_CONFIG_VERSION}$`, "m");

function setupDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "signet-legacy-routing-migration-"));
	mkdirSync(join(dir, "memory"), { recursive: true });
	return dir;
}

describe("migrateLegacyRoutingToRegistry (#947 v4, #1004 v5 cleanup)", () => {
	it("repairs retired synthesis in an already-v8 config before strict loading (#1380)", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`configVersion: 8
memory:
  pipelineV2:
    enabled: true
    extraction: {}
    writeGate:
      threshold: 0.45
    durability:
      enabled: true
    synthesis:
      enabled: false
      timeout: 120000
    paused: false
inference:
  workloads:
    memoryExtraction:
      target: canonical/default
  targets:
    canonical:
      executor: openai-compatible
      models:
        default:
          model: local-model
`,
			);

			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toMatch(VERSION_LINE);
			expect(after).not.toMatch(/^\s+synthesis:/m);
			expect(after).not.toContain("writeGate:");
			expect(after).not.toContain("durability:");
			expect(() => loadMemoryConfig(dir)).not.toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("compiles legacy extraction and removes the obsolete synthesis block", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    enabled: true
    extraction:
      provider: openrouter
      model: anthropic/claude-haiku
      endpoint: https://openrouter.ai/api/v1
      fallbackProvider: ollama
      timeout: 90000            # tuning — must be preserved
    synthesis:
      enabled: true
      provider: anthropic
      model: claude-haiku
      maxTokens: 1024           # tuning — must be preserved
`,
			);
			expect(() => readRuntimeConfig(dir)).not.toThrow();
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("inference:");
			expect(after).toMatch(/accounts:\s*\n\s+legacy-openrouter:/);
			expect(after).toMatch(/providerFamily: openrouter/);
			expect(after).toMatch(/credentialRef: OPENROUTER_API_KEY/);
			expect(after).toMatch(/legacy-extraction:/);
			expect(after).toMatch(/executor: openrouter/);
			expect(after).toMatch(/account: legacy-openrouter/);
			expect(after).toMatch(/model: anthropic\/claude-haiku/);
			expect(after).toMatch(/memoryExtraction:\s*\n\s+target: legacy-extraction\/default/);
			expect(after).not.toContain("sessionSynthesis");
			expect(after).not.toContain("legacy-synthesis");
			expect(after).not.toMatch(/provider: openrouter/);
			expect(after).not.toMatch(/fallbackProvider:/);
			expect(after).not.toMatch(/memory.pipelineV2.synthesis/);
			expect(after).toContain("timeout: 90000");
			expect(after).not.toContain("maxTokens: 1024");
			expect(after).toMatch(VERSION_LINE);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("removes retired routing from an already-versioned config before strict loading", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`configVersion: 7
memory:
  synthesis:
    harness: openclaw
    model: sonnet
  pipelineV2:
    enabled: true
    allowRemoteProviders: false
    extraction:
      provider: openrouter
      model: anthropic/claude-haiku
      endpoint: https://openrouter.ai/api/v1
      strength: high
    synthesis:
      enabled: true
      timeout: 90000
      maxTokens: 1024
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toMatch(VERSION_LINE);
			expect(after).not.toContain("allowRemoteProviders");
			expect(after).not.toContain("provider: openrouter");
			expect(after).not.toMatch(/^\s+synthesis:/m);
			expect(after).toContain("strength: high");
			expect(() => loadMemoryConfig(dir)).not.toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("removes unsupported settings, keeps them in the backup and starts", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`configVersion: 7
memory:
  pipelineV2:
    enabled: true
    extraction:
      provider: groq
      model: llama-3
      endpoint: https://api.groq.com/openai/v1
`,
			);

			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toMatch(VERSION_LINE);
			expect(after).not.toContain("groq");
			expect(after).not.toContain("legacy-extraction");
			expect(readFileSync(join(dir, "agent.yaml.v7.bak"), "utf-8")).toContain("provider: groq");
			expect(() => loadMemoryConfig(dir)).not.toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("compiles legacy flat extraction routing instead of deleting it", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    extractionProvider: openrouter
    extractionModel: anthropic/claude-haiku
    extractionEndpoint: https://openrouter.ai/api/v1
    extractionStrength: high
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");

			expect(after).toMatch(/legacy-extraction:/);
			expect(after).toMatch(/executor: openrouter/);
			expect(after).toMatch(/model: anthropic\/claude-haiku/);
			expect(after).toMatch(/target: legacy-extraction\/default/);
			expect(after).toMatch(/strength: high/);
			expect(after).not.toContain("extractionProvider:");
			expect(after).not.toContain("extractionModel:");
			expect(after).not.toContain("extractionEndpoint:");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("converts nothing when an unsupported flat provider differs from the nested one", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`configVersion: 3
memory:
  pipelineV2:
    extractionProvider: groq
    extractionModel: groq/legacy
    extraction:
      provider: openrouter
      model: anthropic/claude-haiku
      endpoint: https://openrouter.ai/api/v1
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");

			expect(after).not.toContain("groq");
			expect(after).not.toContain("openrouter");
			expect(after).not.toContain("legacy-extraction");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves a nested base_url when compiling the legacy route", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    extraction:
      provider: openai-compatible
      model: local-model
      base_url: http://127.0.0.1:9999/v1
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");

			expect(after).toMatch(/executor: openai-compatible/);
			expect(after).toMatch(/endpoint: http:\/\/127\.0\.0\.1:9999\/v1/);
			expect(after).not.toContain("base_url:");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("creates no account for local providers (ollama/llama-cpp/local-openai-compat)", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    extraction:
      provider: ollama
      model: gemma4
      endpoint: http://127.0.0.1:11434
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toMatch(/executor: ollama/);
			expect(after).not.toMatch(/legacy-ollama:/);
			expect(after).not.toMatch(/account:/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not convert the command provider", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    extraction:
      provider: command
      command:
        bin: ./my-script
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).not.toContain("provider: command");
			expect(after).not.toContain("my-script");
			expect(() => loadMemoryConfig(dir)).not.toThrow();
			expect(after).not.toMatch(/legacy-extraction:/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("is idempotent — a second run is a no-op", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    extraction:
      provider: openrouter
      model: x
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

	it("stamps v5 even when there is no legacy routing to migrate", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    enabled: true
inference:
  targets:
    background:
      executor: openai-compatible
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toMatch(VERSION_LINE);
			expect(after).toContain("background:");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("cleans flat routing keys from already-migrated v4 configs while preserving tuning", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`configVersion: 4
memory:
  pipelineV2:
    enabled: true
    extractionProvider: openrouter
    extractionModel: gpt-5.3-codex-spark
    extractionStrength: medium
    extractionTimeout: 45000
    extraction:
      harness: codex
      timeout: 90000
      strength: low
inference:
  targets:
    background-acpx:
      executor: acpx
      models:
        default:
          model: gpt-5.3-codex-spark
  workloads:
    memoryExtraction:
      target: background-acpx/default
`,
			);

			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");

			expect(after).toMatch(VERSION_LINE);
			expect(after).not.toContain("extractionProvider:");
			expect(after).not.toContain("extractionModel:");
			expect(after).not.toContain("extractionStrength:");
			expect(after).toMatch(/extraction:\s*\n\s+harness: codex\s*\n\s+timeout: 90000\s*\n\s+strength: medium/);
			expect(after).toContain("extractionTimeout: 45000");
			expect(after).toContain("enabled: true");
			expect(after).toContain("target: background-acpx/default");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps canonical strength when the legacy flat value is null", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`configVersion: 4
memory:
  pipelineV2:
    extractionStrength: null
    extraction:
      strength: high
`,
			);

			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");

			expect(after).not.toContain("extractionStrength:");
			expect(after).toContain("strength: high");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses an unparseable file", async () => {
		const dir = setupDir();
		try {
			writeFileSync(join(dir, "agent.yaml"), "memory:\n  [unterminated");
			await expect(migrateAgentConfig(dir)).rejects.toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("removes stale session synthesis routing in v6 and is idempotent", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`configVersion: 5
inference:
  targets:
    background:
      executor: ollama
      models:
        default:
          model: qwen3:4b
    legacy-synthesis:
      executor: llama-cpp
      models:
        default:
          model: qwen3:4b
    aggregation:
      executor: openrouter
      models:
        default:
          model: deepseek/deepseek-v4-flash
  workloads:
    memoryExtraction:
      target: background/default
    sessionSynthesis:
      target: legacy-synthesis/default
    aggregateRecall:
      target: aggregation/default
  taskClasses:
    session_synthesis:
      reasoning: medium
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toMatch(VERSION_LINE);
			expect(after).not.toContain("sessionSynthesis");
			expect(after).not.toContain("legacy-synthesis");
			expect(after).not.toContain("session_synthesis");
			expect(after).toContain("target: aggregation/default");
			await migrateAgentConfig(dir);
			expect(readFileSync(join(dir, "agent.yaml"), "utf-8")).toBe(after);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not create a synthesis target when synthesis.enabled is false", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    synthesis:
      enabled: false
      provider: openrouter
      model: anthropic/claude-sonnet
    extraction:
      provider: openrouter
      model: anthropic/claude-haiku
`,
			);
			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("legacy-extraction");
			expect(after).not.toContain("sessionSynthesis");
			expect(after).not.toContain("legacy-synthesis");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("removes retired extraction writer config in v7 and is idempotent", async () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`configVersion: 6
memory:
  pipelineV2:
    enabled: true
    writeGate:
      threshold: 0.45
    durability:
      enabled: true
    writeGateEnabled: true
    writeGateThreshold: 0.5
    writeGateContinuityDiscount: 0.2
    extraction:
      timeout: 30000
`,
			);

			await migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toMatch(VERSION_LINE);
			for (const key of [
				"writeGate:",
				"durability:",
				"writeGateEnabled:",
				"writeGateThreshold:",
				"writeGateContinuityDiscount:",
			]) {
				expect(after).not.toContain(key);
			}
			expect(after).toContain("timeout: 30000");
			expect(() => loadMemoryConfig(dir)).not.toThrow();

			await migrateAgentConfig(dir);
			expect(readFileSync(join(dir, "agent.yaml"), "utf-8")).toBe(after);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
