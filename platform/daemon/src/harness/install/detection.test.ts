import "../../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HarnessId, detectHarnesses } from "./registry";

let TMP = "";
const ENVIRONMENT_KEYS = [
	"HOME",
	"USERPROFILE",
	"FORGE_CONFIG",
	"HERMES_HOME",
	"HERMES_REPO",
	"KIMI_CODE_HOME",
	"KIMI_SHARE_DIR",
	"PATH",
	"PI_CODING_AGENT_DIR",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
] as const;
const ORIGINAL_ENVIRONMENT = new Map<string, string | undefined>(
	ENVIRONMENT_KEYS.map((key) => [key, process.env[key]]),
);

afterEach(() => {
	for (const [key, value] of ORIGINAL_ENVIRONMENT) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(TMP, { recursive: true, force: true });
});

beforeEach(() => {
	TMP = mkdtempSync(join(tmpdir(), "signet-harness-detection-"));
	for (const key of ENVIRONMENT_KEYS) delete process.env[key];
	process.env.HOME = TMP;
	process.env.PATH = join(TMP, "bin");
});

describe("detectHarnesses", () => {
	const detectedHarnesses: readonly {
		readonly name: string;
		readonly harness: HarnessId;
		readonly setup: () => void;
	}[] = [
		{
			name: "detects Hermes Agent in the default ~/.hermes install path",
			harness: "hermes-agent",
			setup: () => mkdirSync(join(TMP, ".hermes", "plugins", "memory"), { recursive: true }),
		},
		{
			name: "detects Hermes Agent from HERMES_HOME without HERMES_REPO",
			harness: "hermes-agent",
			setup: () => {
				const hermesHome = join(TMP, "custom-hermes-home");
				process.env.HERMES_HOME = hermesHome;
				mkdirSync(join(hermesHome, "plugins", "memory"), { recursive: true });
			},
		},
		{
			name: "detects Hermes Agent in the managed ~/.hermes/hermes-agent checkout",
			harness: "hermes-agent",
			setup: () => mkdirSync(join(TMP, ".hermes", "hermes-agent", "plugins", "memory"), { recursive: true }),
		},
		{
			name: "detects Hermes Agent before the Signet memory plugin is installed",
			harness: "hermes-agent",
			setup: () => {
				const hermesRepo = join(TMP, "hermes-agent");
				process.env.HERMES_REPO = hermesRepo;
				mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
			},
		},
		{
			name: "detects ForgeCode from the default ~/.forge config path",
			harness: "forge",
			setup: () => {
				mkdirSync(join(TMP, ".forge"), { recursive: true });
				writeFileSync(join(TMP, ".forge", ".mcp.json"), "{}\n");
			},
		},
		{
			name: "detects ForgeCode from the legacy ~/forge config path",
			harness: "forge",
			setup: () => {
				mkdirSync(join(TMP, "forge"), { recursive: true });
				writeFileSync(join(TMP, "forge", ".forge.toml"), "# config\n");
			},
		},
		{
			name: "detects Kimi from the current ~/.kimi config home",
			harness: "kimi",
			setup: () => {
				mkdirSync(join(TMP, ".kimi"), { recursive: true });
				writeFileSync(join(TMP, ".kimi", "config.toml"), "[loop_control]\nmax_steps = 10\n");
			},
		},
		{
			name: "detects Kimi from the legacy KIMI_CODE_HOME override",
			harness: "kimi",
			setup: () => {
				const legacyHome = join(TMP, "legacy-kimi");
				process.env.KIMI_CODE_HOME = legacyHome;
				mkdirSync(legacyHome, { recursive: true });
				writeFileSync(join(legacyHome, "config.toml"), "[loop_control]\nmax_steps = 10\n");
			},
		},
		{
			name: "detects Kimi from its command on PATH",
			harness: "kimi",
			setup: () => {
				mkdirSync(join(TMP, "bin"), { recursive: true });
				writeFileSync(join(TMP, "bin", "kimi"), "");
			},
		},
		{
			name: "detects Muse Code from its command on PATH",
			harness: "muse-code",
			setup: () => {
				mkdirSync(join(TMP, "bin"), { recursive: true });
				writeFileSync(join(TMP, "bin", "muse"), "");
			},
		},
		{
			name: "detects an Oh My Pi agent directory through the integration detector",
			harness: "oh-my-pi",
			setup: () => mkdirSync(join(TMP, ".omp", "agent"), { recursive: true }),
		},
		{
			name: "detects a Pi agent directory through the integration detector",
			harness: "pi",
			setup: () => mkdirSync(join(TMP, ".pi", "agent"), { recursive: true }),
		},
	];

	for (const { name, harness, setup } of detectedHarnesses) {
		test(name, async () => {
			setup();
			expect(await detectHarnesses()).toEqual([harness]);
		});
	}

	test("uses USERPROFILE when HOME is unavailable", async () => {
		const userProfile = join(TMP, "user-profile");
		delete process.env.HOME;
		process.env.USERPROFILE = userProfile;
		mkdirSync(join(userProfile, ".omp", "agent"), { recursive: true });
		mkdirSync(join(userProfile, ".pi", "agent"), { recursive: true });

		expect(await detectHarnesses()).toEqual(expect.arrayContaining(["pi", "oh-my-pi"]));
	});

	test("detects configured Oh My Pi and Pi directories", async () => {
		process.env.PI_CODING_AGENT_DIR = join(TMP, "shared-agent");
		mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });

		expect(await detectHarnesses()).toEqual(["pi", "oh-my-pi"]);
	});

	test("reports nothing on a machine without harnesses", async () => {
		expect(await detectHarnesses()).toEqual([]);
	});
});
