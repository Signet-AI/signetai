import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EXTERNAL_NODE } from "../platform/daemon/build-externals";
import {
	NATIVE_BINARY_MAX_BYTES,
	NATIVE_DAEMON_JS_MAX_BYTES,
} from "../platform/daemon/src/runtime/update/native-release-limits";

import {
	collectManifestIssues,
	collectNativeManifestIssues,
	collectNativeReleasePackageIssues,
	collectWorkspacePackages,
	isPublishableWorkspacePackage,
	listPublishableManifestTargets,
	listWorkspacePackageFiles,
	parseNativePlatformPackages,
	parseSupportedNativePlatforms,
} from "./check-publish-manifests";

function writeJson(file: string, value: unknown): void {
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

describe("check-publish-manifests", () => {
	test("keeps releases manual with explicit dispatch channels", () => {
		const root = join(import.meta.dir, "..");
		const workflow = readFileSync(join(root, ".github", "workflows", "release.yml"), "utf-8");

		expect(workflow).toContain("  workflow_dispatch:\n    inputs:");
		expect(workflow).not.toMatch(/^\s*push:/m);
	});

	test("does not ship the retired threaded extraction worker", () => {
		const root = join(import.meta.dir, "..");
		const daemonBuild = readFileSync(join(root, "platform", "daemon", "build.ts"), "utf-8");
		const nativeBuild = readFileSync(join(root, "scripts", "build-native-bun.ts"), "utf-8");

		expect(daemonBuild).not.toContain('entrypoint: "./src/pipeline/extraction-thread.ts"');
		expect(daemonBuild).not.toContain('outfile: "./dist/extraction-thread.js"');
		expect(nativeBuild).not.toContain("extraction-thread");
	});

	test("keeps Docker build COPY sources present in the repository", () => {
		const root = join(import.meta.dir, "..");
		const dockerfile = readFileSync(join(root, "deploy", "docker", "Dockerfile"), "utf-8");
		const copySourcePattern = /^COPY (?<source>\S+) \S+$/gm;
		const missingSources: string[] = [];

		for (const match of dockerfile.matchAll(copySourcePattern)) {
			const source = match.groups?.source;
			if (source && !source.startsWith("--from=") && !existsSync(join(root, source))) {
				missingSources.push(source);
			}
		}

		expect(missingSources).toEqual([]);
		expect(dockerfile).toContain("RUN bun run build:native-bun");
		expect(dockerfile).toContain('pkg="sqlite-vec-${TARGETOS}-${arch}"');
		expect(dockerfile).toContain("ENV SIGNET_VEC_PATH=/app/sqlite-vec/vec0.so");
		expect(dockerfile).toContain("COPY --from=build /app/dist/native/signet ./bin/signet");
		expect(dockerfile).toContain("COPY --from=build /app/dist/docker-sqlite-vec ./sqlite-vec");
		expect(dockerfile).not.toContain("/app/dist/signetai/dist");
		expect(dockerfile).not.toContain("/app/dist/signetai/dashboard");
		expect(dockerfile).not.toContain("/app/dist/signetai/skills");
	});

	test("keeps Node daemon build banner from colliding with esbuild require helper", () => {
		const root = join(import.meta.dir, "..");
		const daemonBuild = readFileSync(join(root, "platform", "daemon", "build.ts"), "utf-8");
		const banner = "const require = __createRequire(import.meta.url);";

		expect(daemonBuild).toContain(banner);
		expect(daemonBuild).not.toContain("const __require =");
	});

	test("routes forced daemon builds through the Node/esbuild path", () => {
		const root = join(import.meta.dir, "..");
		const daemonBuild = readFileSync(join(root, "platform", "daemon", "build.ts"), "utf-8");

		expect(daemonBuild).toContain('const forceNodeBuild = process.env.FORCE_NODE_BUILD === "1";');
		expect(daemonBuild).toContain('const isBun = typeof Bun !== "undefined" && !forceNodeBuild;');
		expect(daemonBuild).toContain("external: EXTERNAL_NODE,");
		expect(EXTERNAL_NODE).toContain("bun:ffi");
	});

	test("keeps daemon tokenizer assets stable and native keyring external in Node builds", () => {
		const root = join(import.meta.dir, "..");
		const daemonBuild = readFileSync(join(root, "platform", "daemon", "build.ts"), "utf-8");

		expect(daemonBuild).toContain('asset: "dist/[name].[ext]"');
		expect(daemonBuild).toContain('assetNames: "[name]"');
		expect(daemonBuild).toContain("external: EXTERNAL_NODE,");
		expect(EXTERNAL_NODE).toContain("@napi-rs/keyring");
	});

	test("keeps the native SQLite loader ESM-safe", () => {
		const root = join(import.meta.dir, "..");
		const source = readFileSync(join(root, "platform", "core", "binding", "native.ts"), "utf-8");
		expect(source).toContain('import { createRequire } from "node:module";');
		expect(source).toContain("createRequire(import.meta.url)");
		expect(source).not.toContain('await import("node:module")');
		expect(source).not.toContain('({ Database } = require("bun:sqlite"));');
	});

	test("builds native Signet binaries in the release matrix", () => {
		const root = join(import.meta.dir, "..");
		const workflow = readFileSync(join(root, ".github", "workflows", "release.yml"), "utf-8");
		const buildScript = readFileSync(join(root, "scripts", "build-native-bun.ts"), "utf-8");
		const rootPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")) as {
			scripts?: Record<string, string>;
		};

		expect(rootPackage.scripts?.["build:native-bun"]).toBe("bun scripts/build-native-bun.ts");
		expect(buildScript).toContain("bun");
		expect(buildScript).toContain("build");
		expect(buildScript).toContain("--compile");
		expect(buildScript).toContain("nativeBinaryNames");
		expect(buildScript).toContain("rmSync(join(outDir, name), { force: true })");
		expect(buildScript).toContain("bun-linux-arm64");
		expect(buildScript).toContain('createRequire(join(root, "platform", "daemon", "package.json"))');
		expect(buildScript).toContain("surfaces/cli/src/cli.ts");
		expect(buildScript).toContain('join(root, "surfaces", "cli", "templates")');
		expect(buildScript).toContain('join(root, "skills")');
		expect(buildScript).toContain("templateAssets");
		expect(buildScript).toContain("skillAssets");
		expect(buildScript).toContain("connectorAssets");
		expect(buildScript).toContain("process.env.SIGNET_VERSION");
		expect(buildScript).toContain("process.env.SIGNET_VERSION?.trim()");
		expect(buildScript).toContain("SIGNET_TEMPLATES_DIR");
		expect(buildScript).toContain("SIGNET_SKILLS_SOURCE");
		expect(buildScript).toContain("SIGNET_CONNECTOR_ASSETS_DIR");
		expect(buildScript).not.toContain('"@1password/sdk"');
		expect(workflow).toContain("build-native:");
		expect(workflow).toContain("platform: linux-x64");
		expect(workflow).toContain("asset: signet-linux-x64");
		expect(workflow).toContain("platform: linux-arm64");
		expect(workflow).toContain("asset: signet-linux-arm64");
		expect(workflow).toContain("os: ubuntu-24.04-arm");
		expect(workflow).toContain("platform: darwin-x64");
		expect(workflow).toContain("asset: signet-darwin-x64");
		expect(workflow).toContain("os: macos-15-intel");
		expect(workflow).not.toContain("os: macos-13");
		expect(workflow).toContain("platform: darwin-arm64");
		expect(workflow).toContain("asset: signet-darwin-arm64");
		expect(workflow).toContain("platform: win32-x64");
		expect(workflow).toContain("asset: signet-win32-x64.exe");
		expect(workflow.indexOf("run: bun run build:dashboard")).toBeLessThan(
			workflow.indexOf("run: bun run build:native-bun"),
		);
		expect(workflow).toContain("bun run build:native-bun");
		expect(workflow).toContain('./dist/native/"$RELEASE_ASSET" --help');
		expect(workflow).not.toContain("if: matrix.platform != 'linux-arm64'");
	});

	test("trims native Signet version overrides before package metadata fallback", () => {
		const root = join(import.meta.dir, "..");
		const cliSource = readFileSync(join(root, "surfaces", "cli", "src", "cli.ts"), "utf-8");
		const stateSource = readFileSync(join(root, "platform", "daemon", "src", "http", "routes", "state.ts"), "utf-8");

		expect(cliSource).toContain("process.env.SIGNET_VERSION?.trim()");
		expect(cliSource).not.toContain("return process.env.SIGNET_VERSION;");
		expect(stateSource).toContain('readEnvTrimmed("SIGNET_VERSION")');
		expect(stateSource).not.toContain("return process.env.SIGNET_VERSION;");
	});

	test("publishes native release assets, native package tarballs, and the native manifest", () => {
		const root = join(import.meta.dir, "..");
		const workflow = readFileSync(join(root, ".github", "workflows", "release.yml"), "utf-8");
		const promoteWorkflow = readFileSync(join(root, ".github", "workflows", "promote-release.yml"), "utf-8");
		const manifestScript = readFileSync(join(root, "scripts", "generate-native-manifest.ts"), "utf-8");

		expect(workflow).toContain('gh release download "v${NEW_VERSION}" --pattern "signet-*"');
		expect(workflow).toContain('SIGNET_VERSION="$NEW_VERSION" bun scripts/generate-native-manifest.ts');
		expect(workflow).toContain("dist/native/native-manifest.json");
		expect(workflow.indexOf('SIGNET_VERSION="$NEW_VERSION" bun scripts/generate-native-manifest.ts')).toBeLessThan(
			workflow.indexOf("bun scripts/check-publish-manifests.ts"),
		);
		expect(workflow.indexOf('SIGNET_VERSION="$NEW_VERSION" bun scripts/generate-native-manifest.ts')).toBeLessThan(
			workflow.indexOf('stage_native_package "linux-x64" "signet-linux-x64" "signet"'),
		);
		expect(workflow.indexOf('stage_native_package "win32-x64" "signet-win32-x64.exe" "signet.exe"')).toBeLessThan(
			workflow.indexOf("npm pkg set --prefix dist/signetai"),
		);
		expect(workflow.indexOf("npm pkg set --prefix dist/signetai")).toBeLessThan(
			workflow.indexOf("bun scripts/check-publish-manifests.ts"),
		);
		expect(workflow.indexOf("bun scripts/check-publish-manifests.ts")).toBeLessThan(
			workflow.indexOf('publish_npm_package "${STAGED_NPM_ROOT}/core"'),
		);
		expect(workflow.indexOf('publish_npm_package "${STAGED_NPM_ROOT}/core"')).toBeLessThan(
			workflow.indexOf('publish_npm_package "${STAGED_NPM_ROOT}/connector-base"'),
		);
		expect(workflow.indexOf('publish_npm_package "${STAGED_NPM_ROOT}/connector-base"')).toBeLessThan(
			workflow.indexOf('publish_npm_package "${STAGED_NPM_ROOT}/connector-codex"'),
		);
		expect(workflow.indexOf('publish_npm_package "${STAGED_NPM_ROOT}/connector-codex"')).toBeLessThan(
			workflow.indexOf('publish_npm_package "${STAGED_NPM_ROOT}/codex-plugin"'),
		);
		expect(workflow.indexOf('publish_npm_package "${STAGED_NPM_ROOT}/codex-plugin"')).toBeLessThan(
			workflow.indexOf("publish_npm_package dist/signetai\n"),
		);
		expect(workflow).toContain('stage_native_package "linux-x64" "signet-linux-x64" "signet"');
		expect(workflow).toContain('stage_native_package "linux-arm64" "signet-linux-arm64" "signet"');
		expect(workflow).toContain('stage_native_package "darwin-x64" "signet-darwin-x64" "signet"');
		expect(workflow).toContain('stage_native_package "darwin-arm64" "signet-darwin-arm64" "signet"');
		expect(workflow).toContain('stage_native_package "win32-x64" "signet-win32-x64.exe" "signet.exe"');
		expect(workflow).toContain('npm pack "./${package_dir}" --pack-destination dist/native-packages');
		expect(workflow).not.toContain('npm pack "${package_dir}"');
		expect(workflow).toContain('gh release upload "v${NEW_VERSION}" dist/native-packages/*.tgz --clobber');
		expect(workflow).toContain(
			'"optionalDependencies.signetai-linux-x64=${release_url}/signetai-linux-x64-${NEW_VERSION}.tgz"',
		);
		expect(workflow).toContain('SIGNET_EXPECT_NATIVE_OPTIONAL_DEPS: "1"');
		expect(workflow).not.toContain("publish_npm_package dist/signetai-linux-x64");
		expect(workflow).not.toContain("publish_npm_package dist/signetai-linux-arm64");
		expect(workflow).not.toContain("publish_npm_package dist/signetai-darwin-x64");
		expect(workflow).not.toContain("publish_npm_package dist/signetai-darwin-arm64");
		expect(workflow).not.toContain("publish_npm_package dist/signetai-win32-x64");
		expect(workflow).toContain('scripts/advance-npm-dist-tag.sh "${package_name}" "${NEW_VERSION}" next');
		expect(workflow).not.toContain('npm dist-tag add "${package_name}@${NEW_VERSION}" next');
		expect(workflow).toContain("NPM_CONFIG_USERCONFIG: ${{ runner.temp }}/.npmrc");
		expect(workflow).toContain("npm publish --tag release-staging --access public");
		expect(workflow).not.toContain("npm publish --tag next");
		expect(workflow).toContain('gh release edit "v${NEW_VERSION}" --draft=false');
		expect(workflow).toContain('bun scripts/stage-npm-publish.ts "${RUNNER_TEMP}/signet-npm-publish"');
		expect(workflow).toContain('STAGED_NPM_ROOT="${RUNNER_TEMP}/signet-npm-publish"');
		expect(workflow).toContain('publish_npm_package "${STAGED_NPM_ROOT}/connector-claude-code"');
		expect(workflow).toContain('publish_npm_package "${STAGED_NPM_ROOT}/connector-gemini"');
		expect(workflow).toContain('publish_npm_package "${STAGED_NPM_ROOT}/connector-hermes-agent"');
		expect(workflow).toContain('publish_npm_package "${STAGED_NPM_ROOT}/connector-kimi"');
		expect(workflow).toContain('publish_npm_package "${STAGED_NPM_ROOT}/connector-muse-code"');
		expect(workflow).toContain('publish_npm_package "${STAGED_NPM_ROOT}/connector-oh-my-pi"');
		expect(workflow).toContain('publish_npm_package "${STAGED_NPM_ROOT}/connector-openclaw"');
		expect(workflow).toContain('publish_npm_package "${STAGED_NPM_ROOT}/connector-opencode"');
		expect(workflow).toContain('publish_npm_package "${STAGED_NPM_ROOT}/connector-pi"');
		expect(workflow.indexOf("publish_npm_package dist/signetai\n")).toBeLessThan(
			workflow.indexOf('gh release edit "v${NEW_VERSION}" --draft=false'),
		);
		expect(workflow).not.toContain("npm publish --access public");
		expect(workflow).not.toContain("bundle-latest");
		expect(workflow).not.toContain("deploy/bundle");
		expect(promoteWorkflow).not.toContain('"signetai-linux-x64"');
		expect(promoteWorkflow).not.toContain('"signetai-linux-arm64"');
		expect(promoteWorkflow).not.toContain('"signetai-darwin-x64"');
		expect(promoteWorkflow).not.toContain('"signetai-darwin-arm64"');
		expect(promoteWorkflow).not.toContain('"signetai-win32-x64"');
		expect(promoteWorkflow).toContain('"@signetai/core"');
		expect(promoteWorkflow).toContain('"@signetai/connector-base"');
		expect(promoteWorkflow).toContain('"@signetai/connector-claude-code"');
		expect(promoteWorkflow).toContain('"@signetai/connector-codex"');
		expect(promoteWorkflow).toContain('"@signetai/connector-gemini"');
		expect(promoteWorkflow).toContain('"@signetai/connector-hermes-agent"');
		expect(promoteWorkflow).toContain('"@signetai/connector-kimi"');
		expect(promoteWorkflow).toContain('"@signetai/connector-muse-code"');
		expect(promoteWorkflow).toContain('"@signetai/connector-oh-my-pi"');
		expect(promoteWorkflow).toContain('"@signetai/connector-openclaw"');
		expect(promoteWorkflow).toContain('"@signetai/connector-opencode"');
		expect(promoteWorkflow).toContain('"@signetai/connector-pi"');
		expect(promoteWorkflow).toContain('"@signetai/codex-plugin"');
		expect(promoteWorkflow).toContain('"signetai"');
		expect(promoteWorkflow).toContain('npm view "${package}@${VERSION}" version >/dev/null');
		expect(promoteWorkflow).toContain('npm dist-tag add "${package}@${VERSION}" latest');
		expect(promoteWorkflow).toContain('"@signetai/signet-memory-openclaw"');
		expect(promoteWorkflow).toContain('latest=$(npm view "${package}@latest" version)');
		expect(promoteWorkflow.indexOf('npm view "${package}@${VERSION}" version >/dev/null')).toBeLessThan(
			promoteWorkflow.indexOf('npm dist-tag add "${package}@${VERSION}" latest'),
		);
		expect(promoteWorkflow.indexOf('latest=$(npm view "${package}@latest" version)')).toBeLessThan(
			promoteWorkflow.indexOf('gh release edit "v${VERSION}"'),
		);
		expect(promoteWorkflow).toContain("NPM_CONFIG_USERCONFIG: ${{ runner.temp }}/.npmrc");
		expect(manifestScript).toContain('name.endsWith(".sha256")');
		expect(manifestScript).toContain("native-manifest.json");
	});

	test("validates generated native manifest coverage against the npm wrapper", () => {
		const installerSource = `
			export const nativePlatforms = {
				"linux-x64": {},
				"linux-arm64": {},
				"darwin-x64": {},
				"darwin-arm64": {},
				"win32-x64": {},
			};
		`;
		const supportedPlatforms = parseSupportedNativePlatforms(installerSource);
		const validSha = "a".repeat(64);

		expect(supportedPlatforms).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]);
		expect(
			collectNativeManifestIssues(
				{
					schemaVersion: 1,
					version: "0.1.0",
					assets: supportedPlatforms.map((platform) => ({
						name: platform.startsWith("win32-") ? `signet-${platform}.exe` : `signet-${platform}`,
						platform,
						sha256: validSha,
						size: 1,
					})),
				},
				supportedPlatforms,
			),
		).toEqual([]);

		expect(
			collectNativeManifestIssues(
				{
					schemaVersion: 1,
					version: "0.1.0",
					assets: [
						{
							name: "signet-linux-x64",
							platform: "linux-x64",
							sha256: validSha,
							size: 1,
						},
					],
				},
				supportedPlatforms,
			),
		).toContainEqual({
			file: "dist/native/native-manifest.json",
			reason:
				"platforms must match npm wrapper support: expected darwin-arm64, darwin-x64, linux-arm64, linux-x64, win32-x64, got linux-x64",
		});

		expect(
			collectNativeManifestIssues(
				{
					schemaVersion: 1,
					version: "0.1.0",
					assets: supportedPlatforms.map((platform) => ({
						name: platform.startsWith("win32-") ? `signet-${platform}.exe` : `signet-${platform}`,
						platform,
						sha256: validSha,
						size: platform === "linux-x64" ? NATIVE_BINARY_MAX_BYTES + 1 : 1,
					})),
					components: { daemonJs: { url: "x.tar.gz", sha256: validSha, size: NATIVE_DAEMON_JS_MAX_BYTES + 1 } },
				},
				supportedPlatforms,
			),
		).toEqual([
			{
				file: "dist/native/native-manifest.json",
				reason: `asset linux-x64 is ${NATIVE_BINARY_MAX_BYTES + 1} bytes, above the ${NATIVE_BINARY_MAX_BYTES} byte updater limit`,
			},
			{
				file: "dist/native/native-manifest.json",
				reason: `component daemonJs is ${NATIVE_DAEMON_JS_MAX_BYTES + 1} bytes, above the ${NATIVE_DAEMON_JS_MAX_BYTES} byte updater limit`,
			},
		]);
	});

	test("validates native release package tarball wiring", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-native-release-package-"));
		const oldExpect = process.env.SIGNET_EXPECT_NATIVE_OPTIONAL_DEPS;
		try {
			process.env.SIGNET_EXPECT_NATIVE_OPTIONAL_DEPS = "1";
			const packageDir = join(root, "dist", "signetai");
			const packageFile = join(packageDir, "package.json");
			mkdirSync(join(packageDir, "bin"), { recursive: true });
			writeJson(packageFile, {
				name: "signetai",
				version: "0.1.0",
				publishConfig: { access: "public" },
				optionalDependencies: {
					"signetai-linux-x64":
						"https://github.com/Signet-AI/signetai/releases/download/v0.1.0/signetai-linux-x64-0.1.0.tgz",
				},
			});
			writeFileSync(
				join(packageDir, "bin", "native-platforms.js"),
				`export const nativePlatforms = {\n\t"linux-x64": { binaryName: "signet", packageName: "signetai-linux-x64" },\n};\n`,
			);

			expect(parseNativePlatformPackages(readFileSync(join(packageDir, "bin", "native-platforms.js"), "utf8"))).toEqual(
				[
					{
						binaryName: "signet",
						packageName: "signetai-linux-x64",
						platform: "linux-x64",
					},
				],
			);
			expect(collectNativeReleasePackageIssues([packageFile])).toContainEqual({
				file: packageFile,
				reason: `missing native package binary ${join(root, "dist", "signetai-linux-x64", "bin", "signet")}`,
			});
		} finally {
			if (oldExpect === undefined) {
				delete process.env.SIGNET_EXPECT_NATIVE_OPTIONAL_DEPS;
			} else {
				process.env.SIGNET_EXPECT_NATIVE_OPTIONAL_DEPS = oldExpect;
			}
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("keeps curl install as a thin verified native-binary downloader", () => {
		const root = join(import.meta.dir, "..");
		const installer = readFileSync(join(root, "web", "marketing", "public", "install.sh"), "utf-8");

		expect(installer).toContain("native-manifest.json");
		expect(installer).toContain("SIGNET_RELEASES_API_BASE");
		expect(installer).toContain("SIGNET_RELEASE_TAG");
		expect(installer).toContain("SIGNET_CHANNEL");
		expect(installer).toContain("sha256sum");
		expect(installer).toContain("shasum -a 256");
		expect(installer).toContain(
			"Published Signet native binaries: linux-x64, linux-arm64, darwin-x64, darwin-arm64, win32-x64",
		);
		expect(installer).toContain('"$binary_path" install --force "$@"');
		expect(installer).not.toContain("bun add -g signetai");
		expect(installer).not.toContain("npm install -g signetai");
		expect(installer).not.toContain("bun.sh/install");
		expect(installer).not.toContain("better-sqlite3");
		expect(installer).not.toContain("releases/latest/download");
		expect(installer).not.toContain("releases/download/bundle-latest");
	});

	test("wires the signet-mcp stdio bundle into the signetai build", () => {
		const root = join(import.meta.dir, "..");
		const wrapper = JSON.parse(readFileSync(join(root, "dist", "signetai", "package.json"), "utf-8")) as {
			scripts?: Record<string, string>;
		};
		const buildScript = readFileSync(join(root, "scripts", "build-signet-mcp.ts"), "utf-8");

		expect(wrapper.scripts?.prebuild).toContain("scripts/build-signet-mcp.ts");
		expect(buildScript).toMatch(
			/join\(\s*root\s*,\s*"platform"\s*,\s*"daemon"\s*,\s*"src"\s*,\s*"http"\s*,\s*"mcp"\s*,\s*"mcp-stdio\.ts"\s*\)/,
		);
		expect(buildScript).toMatch(/join\(\s*root\s*,\s*"dist"\s*,\s*"signetai"\s*,\s*"dist"\s*,\s*"mcp-stdio\.js"\s*\)/);
	});

	test("keeps the signetai package as a thin publishable native wrapper", () => {
		const root = join(import.meta.dir, "..");
		const manifest = JSON.parse(readFileSync(join(root, "dist", "signetai", "package.json"), "utf-8")) as {
			name?: string;
			dependencies?: Record<string, string>;
			optionalDependencies?: Record<string, string>;
			files?: string[];
			publishConfig?: unknown;
			scripts?: Record<string, string>;
			bin?: Record<string, string>;
		};
		const launcher = readFileSync(join(root, "dist", "signetai", "bin", "launch.js"), "utf-8");
		const nativePlatforms = readFileSync(join(root, "dist", "signetai", "bin", "native-platforms.js"), "utf-8");
		const installer = readFileSync(join(root, "dist", "signetai", "scripts", "install-native.js"), "utf-8");

		expect(manifest.name).toBe("signetai");
		expect(manifest.publishConfig).toEqual({ access: "public" });
		expect(manifest.dependencies).toBeUndefined();
		expect(manifest.optionalDependencies).toBeUndefined();
		expect(manifest.files).not.toContain("native/**");
		expect(manifest.scripts?.postinstall).toContain("scripts/install-native.js");
		expect(manifest.bin?.signet).toBe("bin/signet.js");
		expect(manifest.bin?.["signet-mcp"]).toBe("dist/mcp-stdio.js");
		expect(manifest.files).toContain("dist/mcp-stdio.js");
		expect(manifest.files).not.toContain("bin/signet-mcp.js");
		expect(launcher).toContain('join(packageDir, "native"');
		expect(launcher).toContain("resolveNativePackageBinaryPath");
		expect(launcher).toContain("require.resolve");
		expect(nativePlatforms).toContain('"linux-x64"');
		expect(nativePlatforms).toContain('"linux-arm64"');
		expect(nativePlatforms).toContain('"darwin-x64"');
		expect(nativePlatforms).toContain('"darwin-arm64"');
		expect(nativePlatforms).toContain('"win32-x64"');
		expect(nativePlatforms).toContain("packageName");
		expect(installer).toContain("require.resolve");
		expect(installer).toContain("Installed verified Signet native binary");
		expect(installer).toContain("native-manifest.json");
		expect(installer).toContain("installConnectorAssets");
		expect(installer).not.toContain("better-sqlite3");
	});

	test("treats manifests with publishConfig.access public as publishable", () => {
		expect(
			isPublishableWorkspacePackage({
				name: "signetai",
				publishConfig: { access: "public" },
			}),
		).toBe(true);
	});

	test("publishes connector packages with runnable installer bins", () => {
		const root = join(import.meta.dir, "..");
		const connectorPackages = [
			[
				"integrations/claude-code/connector/package.json",
				"@signet/connector-claude-code",
				"signet-connector-claude-code",
			],
			["integrations/codex/connector/package.json", "@signet/connector-codex", "signet-connector-codex"],
			["integrations/gemini/connector/package.json", "@signet/connector-gemini", "signet-connector-gemini"],
			["integrations/kimi/connector/package.json", "@signet/connector-kimi", "signet-connector-kimi"],
			["integrations/muse-code/connector/package.json", "@signet/connector-muse-code", "signet-connector-muse-code"],
			[
				"integrations/hermes-agent/connector/package.json",
				"@signet/connector-hermes-agent",
				"signet-connector-hermes-agent",
			],
			["integrations/oh-my-pi/connector/package.json", "@signet/connector-oh-my-pi", "signet-connector-oh-my-pi"],
			["integrations/openclaw/connector/package.json", "@signet/connector-openclaw", "signet-connector-openclaw"],
			["integrations/opencode/connector/package.json", "@signet/connector-opencode", "signet-connector-opencode"],
			["integrations/pi/connector/package.json", "@signet/connector-pi", "signet-connector-pi"],
			["integrations/codex/plugin/package.json", "@signet/codex-plugin", "signet-codex-plugin"],
		] as const;

		for (const [manifestPath, packageName, binName] of connectorPackages) {
			const manifestFile = join(root, manifestPath);
			const manifest = JSON.parse(readFileSync(manifestFile, "utf-8")) as {
				name?: string;
				publishConfig?: unknown;
				files?: string[];
				bin?: Record<string, string>;
			};
			expect(manifest.name).toBe(packageName);
			expect(manifest.publishConfig).toEqual({ access: "public" });
			expect(manifest.files).toContain("bin");
			expect(manifest.bin?.[binName]).toBe("bin/install.js");
			expect(readFileSync(join(dirname(manifestFile), "bin", "install.js"), "utf-8")).toStartWith(
				"#!/usr/bin/env node",
			);
		}
	});

	test("discovers publishable manifest targets from workspace files", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-publish-manifests-"));
		try {
			const signetaiDir = join(root, "dist", "signetai");
			const adapterDir = join(root, "integrations", "openclaw", "memory-adapter");
			const connectorDir = join(root, "integrations", "pi", "connector");
			mkdirSync(signetaiDir, { recursive: true });
			mkdirSync(adapterDir, { recursive: true });
			mkdirSync(connectorDir, { recursive: true });

			const signetaiFile = join(signetaiDir, "package.json");
			const adapterFile = join(adapterDir, "package.json");
			const connectorFile = join(connectorDir, "package.json");

			writeJson(signetaiFile, {
				name: "signetai",
				publishConfig: { access: "public" },
			});
			writeJson(adapterFile, {
				name: "@signetai/signet-memory-openclaw",
				publishConfig: { access: "public" },
			});
			writeJson(connectorFile, {
				name: "@signet/connector-pi",
			});

			expect(listPublishableManifestTargets([signetaiFile, adapterFile, connectorFile])).toEqual([
				signetaiFile,
				adapterFile,
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("keeps checked-in publishable manifests free of unpublished runtime workspace dependencies", () => {
		const files = listWorkspacePackageFiles();
		const workspacePackages = collectWorkspacePackages(files);
		const issues = collectManifestIssues(listPublishableManifestTargets(files), workspacePackages);

		expect(issues).toEqual([]);
	});

	test("flags runtime dependencies on unpublished workspace packages", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-publish-manifests-"));
		try {
			const signetaiDir = join(root, "dist", "signetai");
			const connectorPiDir = join(root, "integrations", "pi", "connector");
			mkdirSync(signetaiDir, { recursive: true });
			mkdirSync(connectorPiDir, { recursive: true });

			const signetaiFile = join(signetaiDir, "package.json");
			const connectorPiFile = join(connectorPiDir, "package.json");

			writeJson(signetaiFile, {
				name: "signetai",
				version: "1.2.3",
				dependencies: {
					"@signet/connector-pi": "1.2.3",
				},
			});
			writeJson(connectorPiFile, {
				name: "@signet/connector-pi",
				version: "1.2.3",
			});

			const workspacePackages = collectWorkspacePackages([signetaiFile, connectorPiFile]);
			const issues = collectManifestIssues([signetaiFile], workspacePackages);

			expect(issues).toHaveLength(1);
			expect(issues[0]?.reason).toContain("not published");
			expect(issues[0]?.dep).toBe("@signet/connector-pi");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("allows Signet native release tarball optional dependencies", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-publish-manifests-"));
		try {
			const signetaiDir = join(root, "dist", "signetai");
			const nativeDir = join(root, "dist", "signetai-linux-x64");
			mkdirSync(signetaiDir, { recursive: true });
			mkdirSync(nativeDir, { recursive: true });

			const signetaiFile = join(signetaiDir, "package.json");
			const nativeFile = join(nativeDir, "package.json");

			writeJson(signetaiFile, {
				name: "signetai",
				version: "1.2.3",
				optionalDependencies: {
					"signetai-linux-x64":
						"https://github.com/Signet-AI/signetai/releases/download/v1.2.3/signetai-linux-x64-1.2.3.tgz",
				},
				publishConfig: { access: "public" },
			});
			writeJson(nativeFile, {
				name: "signetai-linux-x64",
				version: "1.2.3",
				private: true,
			});

			const workspacePackages = collectWorkspacePackages([signetaiFile, nativeFile]);
			expect(collectManifestIssues([signetaiFile], workspacePackages)).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("flags workspace protocol in runtime dependency fields when the dependency is not publishable", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-publish-manifests-"));
		try {
			const signetaiDir = join(root, "dist", "signetai");
			const connectorDir = join(root, "integrations", "pi", "connector");
			mkdirSync(signetaiDir, { recursive: true });
			mkdirSync(connectorDir, { recursive: true });

			const signetaiFile = join(signetaiDir, "package.json");
			const connectorFile = join(connectorDir, "package.json");
			writeJson(signetaiFile, {
				name: "signetai",
				version: "1.2.3",
				dependencies: {
					"@signet/connector-pi": "workspace:*",
				},
			});
			writeJson(connectorFile, {
				name: "@signet/connector-pi",
				version: "1.2.3",
			});

			const workspacePackages = collectWorkspacePackages([signetaiFile, connectorFile]);
			const issues = collectManifestIssues([signetaiFile], workspacePackages);

			expect(issues).toHaveLength(1);
			expect(issues[0]?.reason).toContain("not published");
			expect(issues[0]?.field).toBe("dependencies");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("keeps bundled Signet internals out of the OpenClaw adapter runtime manifest", () => {
		const root = join(import.meta.dir, "..");
		const rootPackageFile = join(root, "package.json");
		const adapterFile = join(root, "integrations", "openclaw", "memory-adapter", "package.json");
		const sdkFile = join(root, "libs", "sdk", "package.json");
		const coreFile = join(root, "platform", "core", "package.json");

		const rootPackage = JSON.parse(readFileSync(rootPackageFile, "utf-8")) as {
			devDependencies?: Record<string, string>;
			scripts?: Record<string, string>;
		};
		const adapter = JSON.parse(readFileSync(adapterFile, "utf-8")) as {
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
			peerDependenciesMeta?: Record<string, { optional?: boolean }>;
		};

		expect(rootPackage.devDependencies?.["@signet/sdk"]).toBe("workspace:*");
		expect(rootPackage.scripts?.["build:deps"]).toStartWith("bun run --filter '@signet/sdk' build && ");
		expect(adapter.dependencies?.["@signet/sdk"]).toBeUndefined();
		expect(adapter.devDependencies?.["@signet/sdk"]).toBeDefined();
		expect(adapter.peerDependencies?.openclaw).toBe(">=2026.7.1");
		expect(adapter.peerDependenciesMeta?.openclaw?.optional).toBe(true);

		const workspacePackages = collectWorkspacePackages([adapterFile, sdkFile, coreFile]);

		expect(collectManifestIssues([adapterFile], workspacePackages)).toHaveLength(0);

		const releaseRewrittenAdapterDir = mkdtempSync(join(tmpdir(), "signet-openclaw-release-manifest-"));
		try {
			const releaseRewrittenAdapterFile = join(releaseRewrittenAdapterDir, "package.json");
			writeJson(releaseRewrittenAdapterFile, {
				...JSON.parse(readFileSync(adapterFile, "utf-8")),
				version: "1.2.3",
				devDependencies: {
					...adapter.devDependencies,
					"@signet/core": "1.2.3",
					"@signet/sdk": "1.2.3",
				},
			});

			expect(collectManifestIssues([releaseRewrittenAdapterFile], workspacePackages)).toHaveLength(0);
		} finally {
			rmSync(releaseRewrittenAdapterDir, { recursive: true, force: true });
		}
	});

	test("allows runtime dependencies on publishable workspace packages", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-publish-manifests-"));
		try {
			const signetaiDir = join(root, "dist", "signetai");
			const adapterDir = join(root, "integrations", "openclaw", "memory-adapter");
			mkdirSync(signetaiDir, { recursive: true });
			mkdirSync(adapterDir, { recursive: true });

			const signetaiFile = join(signetaiDir, "package.json");
			const adapterFile = join(adapterDir, "package.json");

			writeJson(signetaiFile, {
				name: "signetai",
				version: "1.2.3",
				publishConfig: { access: "public" },
				dependencies: {
					"@signetai/signet-memory-openclaw": "workspace:*",
				},
			});
			writeJson(adapterFile, {
				name: "@signetai/signet-memory-openclaw",
				version: "1.2.3",
				publishConfig: { access: "public" },
			});

			const workspacePackages = collectWorkspacePackages([signetaiFile, adapterFile]);
			const issues = collectManifestIssues([signetaiFile], workspacePackages);

			expect(issues).toHaveLength(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("ignores devDependencies on workspace packages for publish checks", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-publish-manifests-"));
		try {
			const adapterDir = join(root, "integrations", "openclaw", "memory-adapter");
			const coreDir = join(root, "platform", "core");
			mkdirSync(adapterDir, { recursive: true });
			mkdirSync(coreDir, { recursive: true });

			const adapterFile = join(adapterDir, "package.json");
			const coreFile = join(coreDir, "package.json");

			writeJson(adapterFile, {
				name: "@signetai/signet-memory-openclaw",
				version: "1.2.3",
				publishConfig: { access: "public" },
				dependencies: {
					"@sinclair/typebox": "0.34.47",
				},
				devDependencies: {
					"@signet/core": "workspace:*",
				},
			});
			writeJson(coreFile, {
				name: "@signet/core",
				version: "1.2.3",
			});

			const workspacePackages = collectWorkspacePackages([adapterFile, coreFile]);
			const issues = collectManifestIssues([adapterFile], workspacePackages);

			expect(issues).toHaveLength(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("daemon package scripts offer no option the daemon entry point ignores (#2691)", () => {
		const manifest: { readonly scripts: Readonly<Record<string, string>> } = JSON.parse(
			readFileSync(join(import.meta.dir, "..", "platform", "daemon", "package.json"), "utf-8"),
		);
		const misleading = Object.entries(manifest.scripts).filter(([, command]) => /src\/daemon\.ts\s+-/.test(command));
		expect(misleading).toEqual([]);
	});
});
