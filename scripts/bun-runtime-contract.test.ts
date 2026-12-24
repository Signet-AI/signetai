import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";

const root = resolve(import.meta.dir, "..");
const requiredVersion = "1.5.0";

function text(path: string): string {
	return readFileSync(join(root, path), "utf8");
}

describe("Bun runtime contract", () => {
	test("pins one qualified Bun version across package and image builds", () => {
		const pkg = JSON.parse(text("package.json")) as {
			readonly packageManager?: string;
			readonly devDependencies?: Readonly<Record<string, string>>;
		};
		expect(pkg.packageManager).toBe(`bun@${requiredVersion}`);
		expect(pkg.devDependencies?.["bun-types"]).toBe(requiredVersion);

		const lock = text("bun.lock");
		expect(lock).toContain(`"bun-types": "${requiredVersion}"`);

		const dockerfile = text("deploy/docker/Dockerfile");
		expect(dockerfile.match(new RegExp(`FROM oven/bun:${requiredVersion}`, "g"))?.length).toBe(2);
		for (const [path, count] of [
			["evals/agent-coordination/docker/Dockerfile.daemon", 2],
			["evals/agent-coordination/docker/Dockerfile.pi-agent", 1],
		] as const) {
			expect(text(path).match(new RegExp(`FROM oven/bun:${requiredVersion}@sha256:`, "g"))?.length).toBe(count);
		}
		expect(text("surfaces/cli/src/features/desktop-bun.ts")).toContain(
			`DESKTOP_MINIMUM_BUN_VERSION = "${requiredVersion}"`,
		);
		const bootstrap = text("scripts/bench-runpod/pod/bootstrap.sh");
		expect(bootstrap).toContain(`--version 2>/dev/null)" = "${requiredVersion}" ]`);
		expect(bootstrap).toContain(`"bun-v${requiredVersion}"`);

		const workflowsDir = join(root, ".github", "workflows");
		const setupWithoutPinnedPackage: string[] = [];
		const divergentPins: Array<{ name: string; line: string; number: number }> = [];
		for (const name of readdirSync(workflowsDir).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))) {
			const lines = readFileSync(join(workflowsDir, name), "utf8").split("\n");
			for (const [index, line] of lines.entries()) {
				if (/^\s*bun-version:\s*/.test(line)) divergentPins.push({ name, line, number: index + 1 });
				if (line.includes("uses: oven-sh/setup-bun@")) {
					const block = lines.slice(index + 1, index + 4).join("\n");
					if (!block.includes("bun-version-file: package.json")) setupWithoutPinnedPackage.push(`${name}:${index + 1}`);
				}
			}
		}
		expect(divergentPins).toEqual([]);
		expect(setupWithoutPinnedPackage).toEqual([]);
	});

	test("pins bun-types to the qualified Bun version in every workspace", () => {
		const pkg = JSON.parse(text("package.json")) as { readonly workspaces: readonly string[] };
		const divergent: string[] = [];
		for (const pattern of pkg.workspaces) {
			for (const manifest of new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: root })) {
				const workspace = JSON.parse(text(manifest)) as Readonly<
					Record<string, Readonly<Record<string, string>> | undefined>
				>;
				for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
					const version = workspace[field]?.["bun-types"];
					if (version !== undefined && version !== requiredVersion) divergent.push(`${manifest}: ${version}`);
				}
			}
		}
		expect(divergent).toEqual([]);
	});

	test("type checks every workspace with bun check", () => {
		const pkg = JSON.parse(text("package.json")) as { readonly workspaces: readonly string[] };
		const tsc: string[] = [];
		for (const pattern of pkg.workspaces) {
			for (const manifest of new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: root })) {
				const scripts = (JSON.parse(text(manifest)) as { readonly scripts?: Readonly<Record<string, string>> }).scripts;
				for (const [name, script] of Object.entries(scripts ?? {})) {
					if (/\btsc\b/.test(script) && (name.startsWith("typecheck") || script.includes("--noEmit")))
						tsc.push(`${manifest}: ${name}`);
					if (name === "typecheck" && !/\b(bun|astro) check\b/.test(script)) tsc.push(`${manifest}: ${name}`);
				}
			}
		}
		expect(tsc).toEqual([]);
	});

	test("the compiled executable exposes and release CI verifies its embedded runtime", () => {
		const buildScript = text("scripts/build-native-bun.ts");
		expect(buildScript).toContain("SIGNET_RUNTIME_VERSION_SMOKE");
		expect(buildScript).toContain("Bun.version");

		const releaseWorkflow = text(".github/workflows/release.yml");
		expect(releaseWorkflow).toContain("Verify embedded Bun runtime");
		expect(releaseWorkflow).toContain("SIGNET_RUNTIME_VERSION_SMOKE");
		expect(releaseWorkflow).toMatch(/- os: xcode-27\s+platform: darwin-arm64\s+asset: signet-darwin-arm64/);

		const nativeFirstUse = text(".github/workflows/native-first-use.yml");
		for (const [platform, asset] of [
			["linux-x64", "signet-linux-x64"],
			["linux-arm64", "signet-linux-arm64"],
			["darwin-x64", "signet-darwin-x64"],
			["darwin-arm64", "signet-darwin-arm64"],
			["win32-x64", "signet-win32-x64.exe"],
		] as const) {
			expect(nativeFirstUse).toContain(`platform: ${platform}`);
			expect(nativeFirstUse).toContain(`asset: ${asset}`);
		}
		expect(nativeFirstUse).toContain("os: xcode-27");
		expect(nativeFirstUse).toContain(
			["SIGNET_NATIVE_SMOKE_BINARY: ./dist/native/", "$", "{{ matrix.asset }}"].join(""),
		);
	});

	test("macOS native releases run Developer ID signing before artifact upload", () => {
		const releaseWorkflow = text(".github/workflows/release.yml");
		const buildNativeStart = releaseWorkflow.indexOf("\n  build-native:\n");
		const publishStart = releaseWorkflow.indexOf("\n  publish:\n", buildNativeStart);
		const buildNativeWorkflow = releaseWorkflow.slice(buildNativeStart, publishStart);
		const signingStart = buildNativeWorkflow.indexOf(
			"      - name: Sign and verify macOS native binary with Developer ID",
		);
		const signingEnd = buildNativeWorkflow.indexOf("\n      - name:", signingStart + 1);
		const signingStep = buildNativeWorkflow.slice(signingStart, signingEnd);
		const uploadStart = buildNativeWorkflow.indexOf("      - name: Upload to release", signingEnd);

		expect(buildNativeStart).toBeGreaterThanOrEqual(0);
		expect(publishStart).toBeGreaterThan(buildNativeStart);
		expect(signingStart).toBeGreaterThanOrEqual(0);
		expect(signingEnd).toBeGreaterThan(signingStart);
		expect(signingStep).toContain("if: startsWith(matrix.platform, 'darwin-')");
		expect(signingStep).toMatch(/MACOS_CERTIFICATE_P12: \$\{\{ secrets\.MACOS_CERTIFICATE_P12 \}\}/);
		expect(signingStep).toMatch(/MACOS_CERTIFICATE_PASSWORD: \$\{\{ secrets\.MACOS_CERTIFICATE_PASSWORD \}\}/);
		expect(signingStep).toMatch(/APPLE_TEAM_ID: \$\{\{ secrets\.APPLE_TEAM_ID \}\}/);
		expect(signingStep).toMatch(/run: bash scripts\/sign-macos-native\.sh "\.\/dist\/native\/\$\{RELEASE_ASSET\}"/);
		expect(uploadStart).toBeGreaterThan(signingEnd);
		expect(buildNativeWorkflow).toContain("ref: ${{ needs.plan.outputs.sha }}");
		expect(buildNativeWorkflow).toContain("if: inputs.channel != 'check'");
	});
});
