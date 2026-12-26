import "../../../../tests/support/connector-safety.js";
import { describe, expect, it } from "bun:test";
import {
	DEPLOYMENT_TYPE_CHOICES,
	SETUP_HARNESS_CHOICES,
	defaultExtractionProviderForDeployment,
	detectExtractionProviderFromAvailable,
	getDeploymentExtractionGuidance,
} from "./setup-shared.js";

describe("setup deployment defaults", () => {
	it("supports local, vps, and server deployment choices", () => {
		expect(DEPLOYMENT_TYPE_CHOICES).toEqual(["local", "vps", "server"]);
	});

	it("supports Kimi, Hermes Agent, and ForgeCode as setup harness choices", () => {
		expect(SETUP_HARNESS_CHOICES).toContain("kimi");
		expect(SETUP_HARNESS_CHOICES).toContain("hermes-agent");
		expect(SETUP_HARNESS_CHOICES).toContain("forge");
	});

	it("prefers non-local extraction defaults on vps based on ACPX availability and legacy harness detection", () => {
		expect(defaultExtractionProviderForDeployment("vps", "ollama", ["acpx", "claude-code"])).toBe("acpx");
		expect(defaultExtractionProviderForDeployment("vps", "none", ["acpx", "codex"])).toBe("acpx");
		expect(defaultExtractionProviderForDeployment("vps", "none", ["opencode"])).toBe("opencode");
		expect(defaultExtractionProviderForDeployment("vps", "codex")).toBe("codex");
		expect(defaultExtractionProviderForDeployment("vps", "none")).toBe("none");
	});

	it("prefers selected harnesses through ACPX before other detected tooling on vps", () => {
		expect(
			defaultExtractionProviderForDeployment("vps", "claude-code", ["acpx", "claude-code", "codex"], ["codex"]),
		).toBe("acpx");
		expect(
			defaultExtractionProviderForDeployment("vps", "none", ["acpx", "opencode", "claude-code"], ["opencode"]),
		).toBe("acpx");
	});

	it("falls back when selected harness extraction tooling is unavailable on vps", () => {
		expect(defaultExtractionProviderForDeployment("vps", "none", [], ["codex"])).toBe("none");
		expect(defaultExtractionProviderForDeployment("vps", "claude-code", ["claude-code"], ["codex"])).toBe(
			"claude-code",
		);
	});

	it("keeps detected extraction provider for local and server", () => {
		expect(defaultExtractionProviderForDeployment("local", "ollama")).toBe("ollama");
		expect(defaultExtractionProviderForDeployment("server", "codex")).toBe("codex");
	});

	it("preserves local/server detection precedence unless ACPX is available", () => {
		expect(detectExtractionProviderFromAvailable(["ollama", "opencode"])).toBe("ollama");
		expect(detectExtractionProviderFromAvailable(["acpx", "claude-code", "ollama", "opencode"])).toBe("acpx");
		expect(detectExtractionProviderFromAvailable(["opencode"])).toBe("opencode");
		expect(detectExtractionProviderFromAvailable([])).toBe("none");
	});

	it("returns guidance text for each deployment type", () => {
		expect(getDeploymentExtractionGuidance("local").length).toBeGreaterThan(0);
		expect(getDeploymentExtractionGuidance("vps").join(" ").includes("VPS")).toBe(true);
		expect(getDeploymentExtractionGuidance("server").join(" ").includes("Dedicated")).toBe(true);
	});
});
