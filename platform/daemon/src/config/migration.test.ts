import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_CONFIG_VERSION } from "@signet/core";
import { loadMemoryConfig } from "./memory-config";
import { migrateAgentConfig } from "./migration";

function setupDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "signet-config-migration-"));
	mkdirSync(join(dir, "memory"), { recursive: true });
	return dir;
}

afterEach(() => {});

describe("migrateInferenceProviders (#947)", () => {
	it("rewrites folded harness executors to acpx with the mapped agent", () => {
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
			migrateAgentConfig(dir);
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
			expect(after).toMatch(/^configVersion: 9/m);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not insert a duplicate acpx block if one already exists", () => {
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
			migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("executor: acpx");
			expect(after.match(/acpx:/g)).toHaveLength(1);
			expect(after).toMatch(/agent: claude.*user already configured/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("compiles legacy provider fields and leaves the command executor for the parser", () => {
		const dir = setupDir();
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    extraction:
      provider: claude-code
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
			migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("executor: command");
			expect(after).not.toContain("provider: claude-code");
			expect(after).toMatch(/agent: claude\b/);
			expect(after).toMatch(/^configVersion: 9/m);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("is idempotent — a second run is a no-op", () => {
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
			migrateAgentConfig(dir);
			const after1 = readFileSync(join(dir, "agent.yaml"), "utf-8");
			migrateAgentConfig(dir);
			const after2 = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after2).toBe(after1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("compiles a nested legacy Kimi provider into the ACPX registry", () => {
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
			migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toMatch(/executor: acpx/);
			expect(after).toMatch(/agent: kimi/);
			expect(after).toMatch(/model: kimi-k2\.5/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("skips when there is no agent.yaml", () => {
		const dir = setupDir();
		expect(() => migrateAgentConfig(dir)).not.toThrow();
	});

	it("skips an unparseable file without throwing", () => {
		const dir = setupDir();
		try {
			writeFileSync(join(dir, "agent.yaml"), "inference:\n  [unterminated");
			expect(() => migrateAgentConfig(dir)).toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("migrateEmbeddingBaseUrl (#1264)", () => {
	it("rewrites dashboard baseUrl to the daemon's canonical base_url", () => {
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
			migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("base_url: http://192.168.1.10:11434");
			expect(after).not.toContain("baseUrl:");
			expect(after).not.toContain("endpoint:");
			expect(after).toContain("# preserve operator context");
			expect(after).toMatch(/^configVersion: 9/m);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps the canonical value when both endpoint spellings conflict", () => {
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
			migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("base_url: http://127.0.0.1:11434");
			expect(after).not.toContain("baseUrl:");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("leaves retired memory.embeddings configuration for validation", () => {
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
			migrateAgentConfig(dir);
			const after = readFileSync(join(dir, "agent.yaml"), "utf-8");
			expect(after).toContain("memory:");
			expect(after).toContain("embeddings:");
			expect(after).toContain("baseUrl: http://192.168.1.10:11434");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("is idempotent after stamping config version 8", () => {
		const dir = setupDir();
		try {
			writeFileSync(join(dir, "agent.yaml"), "embedding:\n  baseUrl: http://192.168.1.10:11434\n");
			migrateAgentConfig(dir);
			const after1 = readFileSync(join(dir, "agent.yaml"), "utf-8");
			migrateAgentConfig(dir);
			expect(readFileSync(join(dir, "agent.yaml"), "utf-8")).toBe(after1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("migrateAgentConfig document runner", () => {
	function migrate(text: string): { readonly dir: string; readonly after: string } {
		const dir = setupDir();
		writeFileSync(join(dir, "agent.yaml"), text);
		migrateAgentConfig(dir);
		return { dir, after: readFileSync(join(dir, "agent.yaml"), "utf-8") };
	}

	it("flips only the exact legacy default paths (#2168)", () => {
		const { dir, after } = migrate(
			"memory:\n  pipelineV2:\n    graph:\n      enabled: true\n    reranker:\n      enabled: true\n    autonomous:\n      enabled: false\n    hints:\n      enabled: false\n  dreaming:\n    enabled: false\n",
		);
		try {
			const config = loadMemoryConfig(dir);
			expect(config.pipelineV2.autonomous.enabled).toBe(true);
			expect(config.pipelineV2.hints.enabled).toBe(false);
			expect(config.dreaming.enabled).toBe(false);
			expect(after).toMatch(new RegExp(`^configVersion: ${CURRENT_CONFIG_VERSION}$`, "m"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("replaces an old configVersion instead of adding a duplicate key (#2387)", () => {
		for (const text of [
			"configVersion: 1\nagent:\n  name: test\n",
			"configVersion: 2\nconfigVersion: 1\nagent:\n  name: test\n",
		]) {
			const { dir, after } = migrate(text);
			try {
				expect(after.match(/^configVersion:/gm)).toHaveLength(1);
				expect(after).toMatch(new RegExp(`^configVersion: ${CURRENT_CONFIG_VERSION}$`, "m"));
				expect(() => loadMemoryConfig(dir)).not.toThrow();
				expect(readFileSync(join(dir, "agent.yaml.v1.bak"), "utf-8")).toBe(text);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	it("leaves a current config untouched, including explicit disabled toggles", () => {
		const text = `configVersion: ${CURRENT_CONFIG_VERSION}\nmemory:\n  pipelineV2:\n    graph:\n      enabled: false\n`;
		const { dir, after } = migrate(text);
		try {
			expect(after).toBe(text);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("folds retired executors under the providers alias (#2376)", () => {
		const { dir, after } = migrate(
			"configVersion: 2\ninference:\n  providers:\n    old:\n      executor: codex\n      models:\n        default:\n          model: gpt-5\n",
		);
		try {
			expect(after).toContain("executor: acpx");
			expect(after).toMatch(/agent: codex\b/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses a retired config filename instead of migrating it (#2363)", () => {
		const dir = setupDir();
		try {
			writeFileSync(join(dir, "AGENT.yaml"), "agent:\n  name: test\n");
			expect(() => migrateAgentConfig(dir)).toThrow(/rename it to .*agent\.yaml/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects duplicate non-version keys without rewriting the file", () => {
		for (const text of [
			"configVersion: 8\nagent:\n  name: a\nagent:\n  name: b\n",
			"configVersion: 1\nconfigVersion: 2\nmemory:\n  pipelineV2:\n    enabled: true\n    enabled: false\n",
		]) {
			const dir = setupDir();
			try {
				writeFileSync(join(dir, "agent.yaml"), text);
				expect(() => migrateAgentConfig(dir)).toThrow(/duplicate key (agent|memory\.pipelineV2\.enabled)/);
				expect(readFileSync(join(dir, "agent.yaml"), "utf-8")).toBe(text);
				expect(readdirSync(dir).filter((name) => name.includes(".bak") || name.includes(".tmp"))).toEqual([]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});
});
