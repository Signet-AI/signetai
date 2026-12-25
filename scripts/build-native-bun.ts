#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { arch, platform } from "node:os";
import { dirname, join } from "node:path";
import { NATIVE_BINARY_MAX_BYTES } from "../platform/daemon/src/runtime/update/native-release-limits";
import { nativeWorkerBootstrap } from "./lib/native-worker-bootstrap";
import {
	type ShippedPackage,
	packagesFromMetafile,
	packagesInlinedBy,
	readPackage,
	recordShippedPackages,
} from "./shipped-packages";

const root = join(import.meta.dir, "..");
const outDir = join(root, "dist", "native");
const buildDir = join(root, ".native-build");
const workerDir = join(buildDir, "workers");
const platformKey = process.env.SIGNET_NATIVE_PLATFORM ?? `${platform()}-${arch()}`;
const binaryName = platformKey.startsWith("win32-") ? `signet-${platformKey}.exe` : `signet-${platformKey}`;
const outfile = join(outDir, binaryName);
const nativeBinaryNames = [
	"signet",
	"signet.exe",
	"signet-linux-x64",
	"signet-linux-arm64",
	"signet-darwin-x64",
	"signet-darwin-arm64",
	"signet-win32-x64.exe",
] as const;
const daemonRequire = createRequire(join(root, "platform", "daemon", "package.json"));
const tokenizerWasmPath = daemonRequire.resolve("tiktoken/tiktoken_bg.wasm");
const rootPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown };
const nativeVersion = typeof rootPackage.version === "string" ? rootPackage.version : "0.0.0";

mkdirSync(outDir, { recursive: true });
for (const name of nativeBinaryNames) rmSync(join(outDir, name), { force: true });
rmSync(buildDir, { recursive: true, force: true });
mkdirSync(workerDir, { recursive: true });

const shipped: ShippedPackage[] = [];
let bunBuilds = 0;

function runBunBuild(args: readonly string[]): void {
	const metafile = join(buildDir, `metafile-${bunBuilds++}.json`);
	const result = spawnSync(process.execPath, ["build", `--metafile=${metafile}`, ...args], {
		cwd: root,
		stdio: "inherit",
		windowsHide: true,
	});
	if (result.status !== 0) {
		process.exit(result.status ?? 1);
	}
	shipped.push(...packagesFromMetafile(readFileSync(metafile, "utf8"), root));
}

function assertNoUnbundledRelativeRequires(path: string, worker: string): void {
	const source = readFileSync(path, "utf8");
	const specifiers = new Set<string>();
	const pattern = /(?:__)?require[A-Za-z0-9_$]*(?:\.resolve)?\(\s*["'](\.{1,2}[/\\][^"']+)["']\s*\)/g;
	for (const match of source.matchAll(pattern)) {
		const specifier = match[1];
		const normalized = specifier?.replaceAll("\\", "/");
		if (
			specifier !== undefined &&
			normalized !== undefined &&
			!normalized.endsWith(".node") &&
			!normalized.includes("/node_modules/")
		)
			specifiers.add(specifier);
	}
	if (specifiers.size > 0) {
		throw new Error(
			`Native worker ${worker} contains unbundled relative require(s): ${[...specifiers].sort().join(", ")}`,
		);
	}
}

function compileTargetFor(targetPlatform: string): string {
	switch (targetPlatform) {
		case "linux-x64":
			return "bun-linux-x64";
		case "linux-arm64":
			return "bun-linux-arm64";
		case "darwin-x64":
			return "bun-darwin-x64";
		case "darwin-arm64":
			return "bun-darwin-arm64";
		case "win32-x64":
			return "bun-windows-x64";
		default:
			throw new Error(`Unsupported native compile platform: ${targetPlatform}`);
	}
}

function contentTypeFor(path: string): string {
	if (path.endsWith(".html")) return "text/html; charset=utf-8";
	if (path.endsWith(".js")) return "text/javascript; charset=utf-8";
	if (path.endsWith(".css")) return "text/css; charset=utf-8";
	if (path.endsWith(".json")) return "application/json; charset=utf-8";
	if (path.endsWith(".svg")) return "image/svg+xml";
	if (path.endsWith(".png")) return "image/png";
	if (path.endsWith(".ico")) return "image/x-icon";
	if (path.endsWith(".webp")) return "image/webp";
	if (path.endsWith(".avif")) return "image/avif";
	if (path.endsWith(".woff2")) return "font/woff2";
	if (path.endsWith(".otf")) return "font/otf";
	if (path.endsWith(".wasm")) return "application/wasm";
	return "application/octet-stream";
}

function walkFiles(dir: string): string[] {
	return readdirSync(dir)
		.flatMap((name) => {
			const path = join(dir, name);
			const stat = statSync(path);
			return stat.isDirectory() ? walkFiles(path) : stat.isFile() ? [path] : [];
		})
		.sort();
}

const dashboardDir = join(root, "surfaces", "dashboard", "build");
if (!existsSync(join(dashboardDir, "index.html"))) {
	throw new Error(
		`Dashboard build is missing at ${dashboardDir}. Run bun run build:dashboard before build:native-bun.`,
	);
}
const templatesDir = join(root, "surfaces", "cli", "templates");
const skillsDir = join(root, "skills");
const hermesPluginDir = join(root, "integrations", "hermes-agent", "connector", "hermes-plugin");
const graphiqScriptPath = join(root, "scripts", "install-graphiq.sh");
const workerThreadSmokeEntry = join(buildDir, "worker-thread-smoke.ts");
writeFileSync(
	workerThreadSmokeEntry,
	`import { parentPort, threadId } from "node:worker_threads";
if (parentPort === null) throw new Error("worker-thread smoke entrypoint requires a parent port");
parentPort.postMessage({ type: "worker-thread-smoke", pid: process.pid, threadId });
`,
);

const workerEntries = [
	["synthesis-render-worker", "platform/daemon/src/workers/synthesis/synthesis-render-worker.ts"],
	["database-integrity-worker", "platform/daemon/src/db/integrity/database-integrity-worker.ts"],
	["db-owner-worker", "platform/daemon/src/db/owner/db-owner-worker.ts"],
	["native-memory-source-worker", "platform/daemon/src/sources/providers/native-memory/native-memory-source-worker.ts"],
	["harness-install-worker", "platform/daemon/src/harness/install/harness-install-worker.ts"],
	["harness-health-worker", "platform/daemon/src/harness/health/harness-health-worker.ts"],
	["projection-worker", "platform/daemon/src/embeddings/vectors/projection-worker.ts"],
	["export-worker", "platform/daemon/src/embeddings/vectors/export-worker.ts"],
	["content-compute-worker", "platform/daemon/src/transcripts/content/content-compute-worker.ts"],
	["embedding-worker", "platform/daemon/src/inference/embeddings/embedding-worker.ts"],
	["dreaming-token-worker", "platform/daemon/src/inference/providers/dreaming-token-worker.ts"],
	["pi-agent-worker", "platform/daemon/src/inference/providers/pi-agent-worker.ts"],
	["worker-thread-smoke", workerThreadSmokeEntry],
] as const;
const nativeExternalArgs = ["--external", "better-sqlite3", "--external", "@napi-rs/keyring"] as const;
const nativeWorkerExternalArgs = [...nativeExternalArgs, "--loader", ".wasm:base64"] as const;
const coreRequire = createRequire(join(root, "platform", "core", "package.json"));
const nativeAddonAssets = (() => {
	const packagePlatformKey = platformKey.startsWith("linux-") ? `${platformKey}-gnu` : platformKey;
	const packageSuffix = platformKey === "win32-x64" ? "win32-x64-msvc" : packagePlatformKey;
	const platformPackageName = `@napi-rs/keyring-${packageSuffix}`;
	try {
		const keyringPackageJson = coreRequire.resolve("@napi-rs/keyring/package.json");
		const keyringRequire = createRequire(keyringPackageJson);
		const platformPackageJson = keyringRequire.resolve(`${platformPackageName}/package.json`);
		const nodeFile = join(dirname(platformPackageJson), `keyring.${packageSuffix}.node`);
		shipped.push(readPackage(dirname(platformPackageJson)));
		if (!existsSync(nodeFile)) {
			throw new Error(`Required @napi-rs/keyring native asset is missing for ${platformKey}: ${nodeFile}`);
		}
		return [{ name: "napi-rs-keyring", contentBase64: readFileSync(nodeFile).toString("base64") }, sqliteVecAsset()];
	} catch (error) {
		throw new Error(
			`Required native asset is not resolvable for ${platformKey}: ${platformPackageName} (${(error as Error).message})`,
		);
	}
})();
const coreSuffix = platformKey.startsWith("linux-")
	? `${platformKey}-gnu`
	: platformKey === "win32-x64"
		? "win32-x64-msvc"
		: platformKey;
const coreAddon = join(root, "platform/core/binding", `signet-core.${coreSuffix}.node`);
if (!existsSync(coreAddon)) throw new Error(`Required Signet core addon is missing: ${coreAddon}`);
nativeAddonAssets.push({ name: "signet-core", contentBase64: readFileSync(coreAddon).toString("base64") });
nativeAddonAssets.push(
	...signetNativeAsset(
		platformKey === "win32-x64"
			? "win32-x64-msvc"
			: platformKey.startsWith("linux-")
				? `${platformKey}-gnu`
				: platformKey,
	),
);

function signetNativeAsset(packageSuffix: string): { name: string; contentBase64: string }[] {
	const nodeFile = join(root, "platform", "native", `signet-native.${packageSuffix}.node`);
	if (!existsSync(nodeFile)) {
		if (process.env.SIGNET_REQUIRE_NATIVE_ADDON === "1") {
			throw new Error(`Required signet-native addon is missing for ${packageSuffix}: ${nodeFile}`);
		}
		console.warn(`signet-native addon not built for ${packageSuffix}; the compiled binary will use the JS tokenizer`);
		return [];
	}
	return [{ name: "signet-native", contentBase64: readFileSync(nodeFile).toString("base64") }];
}

function sqliteVecFileName(): string {
	return platformKey.startsWith("win32-") ? "vec0.dll" : platformKey.startsWith("darwin-") ? "vec0.dylib" : "vec0.so";
}

function sqliteVecAsset(): { readonly name: string; readonly contentBase64: string } {
	const packageName = `sqlite-vec-${platformKey.replace(/^win32-/, "windows-")}`;
	const packageDir = dirname(coreRequire.resolve(`${packageName}/package.json`));
	shipped.push(readPackage(packageDir));
	const extension = join(packageDir, sqliteVecFileName());
	if (!existsSync(extension)) {
		throw new Error(`Required sqlite-vec extension is missing for ${platformKey}: ${extension}`);
	}
	return { name: "sqlite-vec", contentBase64: readFileSync(extension).toString("base64") };
}

for (const [name, entry] of workerEntries) {
	const output = join(workerDir, `${name}.mjs`);
	let input: string = entry;
	if (name === "db-owner-worker") {
		input = join(buildDir, "db-owner-native.ts");
		writeFileSync(
			input,
			nativeWorkerBootstrap(
				join(root, entry),
				join(root, "platform/daemon/src/runtime/update/native-runtime-assets.ts"),
				nativeAddonAssets.filter((asset) => asset.name === "signet-native" || asset.name === "signet-core"),
			),
		);
	}
	runBunBuild(["--target=bun", "--format=esm", "--outfile", output, ...nativeWorkerExternalArgs, input]);
	assertNoUnbundledRelativeRequires(output, name);
}

const dashboardAssets = walkFiles(dashboardDir).map((path) => {
	const relative = path.slice(dashboardDir.length).replaceAll("\\", "/");
	return {
		path: relative.startsWith("/") ? relative : `/${relative}`,
		contentType: contentTypeFor(path),
		contentBase64: readFileSync(path).toString("base64"),
	};
});
const fileAssetsFor = (dir: string, prefix = "") =>
	walkFiles(dir).map((path) => {
		const relative = path.slice(dir.length).replaceAll("\\", "/");
		const normalized = relative.startsWith("/") ? relative.slice(1) : relative;
		return {
			path: prefix ? `${prefix}/${normalized}` : normalized,
			contentBase64: readFileSync(path).toString("base64"),
			mode: statSync(path).mode & 0o777,
		};
	});
const templateAssets = fileAssetsFor(templatesDir);
const skillAssets = fileAssetsFor(skillsDir);
const connectorAssets = fileAssetsFor(hermesPluginDir, "hermes-agent/hermes-plugin");
const graphiqAssets = [
	{
		path: "scripts/install-graphiq.sh",
		contentBase64: readFileSync(graphiqScriptPath).toString("base64"),
		mode: statSync(graphiqScriptPath).mode & 0o777,
	},
];

const workerAssets: { name: string; contentBase64: string }[] = [
	...workerEntries.map(([name]) => ({
		name,
		contentBase64: readFileSync(join(workerDir, `${name}.mjs`)).toString("base64"),
	})),
];
const transformersPackageJson = daemonRequire.resolve("@huggingface/transformers/package.json");
const transformersDir = dirname(transformersPackageJson);
shipped.push(readPackage(transformersDir));
const transformersRequire = createRequire(transformersPackageJson);
const onnxRuntimeWebPackageJson = transformersRequire.resolve("onnxruntime-web/package.json");
const onnxRuntimeWebDir = dirname(onnxRuntimeWebPackageJson);
const onnxRuntimeWebWasmPath = join(onnxRuntimeWebDir, "dist", "ort.wasm.bundle.min.mjs");
const onnxRuntimeWebRequire = createRequire(onnxRuntimeWebPackageJson);
const onnxRuntimeCommonPackageJson = onnxRuntimeWebRequire.resolve("onnxruntime-common/package.json");
const onnxRuntimeCommonEsmPath = join(dirname(onnxRuntimeCommonPackageJson), "dist", "esm", "index.js");
const transformersWebRuntimePath = join(transformersDir, "dist", "transformers.web.js");
let patchedTransformersWebRuntimeSource = readFileSync(transformersWebRuntimePath, "utf8");
const transformersInlined = packagesInlinedBy(patchedTransformersWebRuntimeSource);
if (transformersInlined.length === 0) {
	throw new Error("Unsupported @huggingface/transformers web runtime: inlined package paths changed");
}
shipped.push(...transformersInlined);
for (const [specifier, resolved] of [
	["onnxruntime-common", onnxRuntimeCommonEsmPath],
	["onnxruntime-web/webgpu", onnxRuntimeWebWasmPath],
] as const) {
	const externalImport = `from ${JSON.stringify(specifier)};`;
	if (patchedTransformersWebRuntimeSource.split(externalImport).length !== 2) {
		throw new Error(`Unsupported @huggingface/transformers web runtime: ${specifier} import changed`);
	}
	patchedTransformersWebRuntimeSource = patchedTransformersWebRuntimeSource.replace(
		externalImport,
		`from ${JSON.stringify(resolved)};`,
	);
}
const customRuntimeAnchor = "  ONNX = globalThis[ORT_SYMBOL];\n";
if (patchedTransformersWebRuntimeSource.split(customRuntimeAnchor).length !== 2) {
	throw new Error("Unsupported @huggingface/transformers web runtime: custom ONNX runtime anchor changed");
}
patchedTransformersWebRuntimeSource = patchedTransformersWebRuntimeSource.replace(
	customRuntimeAnchor,
	`${customRuntimeAnchor}  // The custom-runtime branch does not populate device defaults. A native\n  // onnxruntime-node runtime installed by the embedding worker reports its\n  // backends; otherwise pin the WASM device like the web branch.\n  if (typeof ONNX.listSupportedBackends === 'function') {\n    for (const backend of ONNX.listSupportedBackends()) supportedDevices.push(backend.name);\n    defaultDevices = ['cpu'];\n  } else {\n    supportedDevices.push('wasm');\n    defaultDevices = ['wasm'];\n  }\n`,
);
const nodeDeviceDefault = /defaultDevices = \["cpu"\];/g;
if ((patchedTransformersWebRuntimeSource.match(nodeDeviceDefault) ?? []).length !== 1) {
	throw new Error("Unsupported @huggingface/transformers web runtime: Node device default changed");
}
const deviceDefault = /var DEFAULT_DEVICE = apis\.IS_NODE_ENV \? "cpu" : "wasm";/g;
if ((patchedTransformersWebRuntimeSource.match(deviceDefault) ?? []).length !== 1) {
	throw new Error("Unsupported @huggingface/transformers web runtime: DEFAULT_DEVICE changed");
}
patchedTransformersWebRuntimeSource = patchedTransformersWebRuntimeSource.replace(
	deviceDefault,
	'var DEFAULT_DEVICE = "wasm";',
);
for (const [name, specifier] of [
	["fs", "node:fs"],
	["path", "node:path"],
	["url", "node:url"],
] as const) {
	const nodeStub = new RegExp(`// ignore-modules:node:${name}\\nvar node_${name}_default = \\{\\};`, "g");
	if ((patchedTransformersWebRuntimeSource.match(nodeStub) ?? []).length !== 1) {
		throw new Error(`Unsupported @huggingface/transformers web runtime: node:${name} stub changed`);
	}
	patchedTransformersWebRuntimeSource = patchedTransformersWebRuntimeSource.replace(
		nodeStub,
		`import node_${name}_default from ${JSON.stringify(specifier)};`,
	);
}
for (const returnPathAnchor of [
	"const return_path = apis.IS_NODE_ENV;",
	"return await getModelFile(pretrained_model_name_or_path, fullPath, true, options, apis.IS_NODE_ENV);",
]) {
	if ((patchedTransformersWebRuntimeSource.split(returnPathAnchor).length ?? 0) !== 2) {
		throw new Error("Unsupported @huggingface/transformers web runtime: return_path anchor changed");
	}
	patchedTransformersWebRuntimeSource = patchedTransformersWebRuntimeSource.replace(
		returnPathAnchor,
		returnPathAnchor.replace("apis.IS_NODE_ENV", "false"),
	);
}
const patchedTransformersWebRuntimePath = join(buildDir, "transformers.web.js");
writeFileSync(patchedTransformersWebRuntimePath, patchedTransformersWebRuntimeSource);
const wasmAssets = ["ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"].map((name) => ({
	name,
	contentBase64: readFileSync(join(onnxRuntimeWebDir, "dist", name)).toString("base64"),
}));
writeFileSync(
	join(buildDir, "embedding-worker-transformers-runtime.ts"),
	`import * as onnxRuntime from ${JSON.stringify(onnxRuntimeWebWasmPath)};\nglobalThis[Symbol.for("onnxruntime")] ??= onnxRuntime.default ?? onnxRuntime;\nconst transformers = await import(${JSON.stringify(patchedTransformersWebRuntimePath)});\nexport const { AutoModelForSequenceClassification, AutoTokenizer, Tensor, env, pipeline } = transformers;\n`,
);
runBunBuild([
	"--target=bun",
	"--format=esm",
	"--outfile",
	join(workerDir, "embedding-worker-transformers-runtime.mjs"),
	...nativeExternalArgs,
	join(buildDir, "embedding-worker-transformers-runtime.ts"),
]);
workerAssets.push({
	name: "embedding-worker-transformers-runtime",
	contentBase64: readFileSync(join(workerDir, "embedding-worker-transformers-runtime.mjs")).toString("base64"),
});
const onnxRuntimeNodePackageJson = transformersRequire.resolve("onnxruntime-node/package.json");
const onnxRuntimeNodeVersion = (JSON.parse(readFileSync(onnxRuntimeNodePackageJson, "utf8")) as { version: string })
	.version;
const onnxRuntimeNodeRuntimePath = join(workerDir, "onnxruntime-node-runtime.mjs");
runBunBuild([
	"--target=bun",
	"--format=esm",
	"--outfile",
	onnxRuntimeNodeRuntimePath,
	join(dirname(onnxRuntimeNodePackageJson), "dist", "index.js"),
]);
const onnxRuntimeNodeBindingRequire =
	"require(`../bin/napi-v6/${process.platform}/${process.arch}/onnxruntime_binding.node`)";
let onnxRuntimeNodeRuntimeSource = readFileSync(onnxRuntimeNodeRuntimePath, "utf8");
if (onnxRuntimeNodeRuntimeSource.split(onnxRuntimeNodeBindingRequire).length !== 2) {
	throw new Error("Unsupported onnxruntime-node runtime: native binding require changed");
}
onnxRuntimeNodeRuntimeSource = `${onnxRuntimeNodeRuntimeSource.replace(
	onnxRuntimeNodeBindingRequire,
	'require(globalThis[Symbol.for("signet.onnxruntimeNodeBinding")])',
)}\nexport const signetOnnxRuntimeNodeVersion = ${JSON.stringify(onnxRuntimeNodeVersion)};\n`;
workerAssets.push({
	name: "onnxruntime-node-runtime",
	contentBase64: Buffer.from(onnxRuntimeNodeRuntimeSource).toString("base64"),
});

const embeddedFileImports: string[] = [];
function embedAsFiles(exportName: string, assets: readonly { readonly contentBase64: string }[]): string {
	const entries = assets.map(({ contentBase64, ...metadata }) => {
		const id = `asset${embeddedFileImports.length}`;
		writeFileSync(join(embeddedFileDir, `${id}.bin`), Buffer.from(contentBase64, "base64"));
		embeddedFileImports.push(`import ${id} from "./embedded/${id}.bin" with { type: "file" };\n`);
		return `embedded(${JSON.stringify(metadata)}, ${id})`;
	});
	return `export const ${exportName} = [${entries.join(", ")}];\n`;
}
const embeddedFileDir = join(buildDir, "embedded");
mkdirSync(embeddedFileDir, { recursive: true });
const embeddedExports = [
	embedAsFiles("dashboardAssets", dashboardAssets),
	embedAsFiles("connectorAssets", connectorAssets),
	embedAsFiles("graphiqAssets", graphiqAssets),
	embedAsFiles("skillAssets", skillAssets),
	embedAsFiles("templateAssets", templateAssets),
	embedAsFiles("workerAssets", workerAssets),
	embedAsFiles("wasmAssets", wasmAssets),
	embedAsFiles("nativeAddonAssets", nativeAddonAssets),
];
writeFileSync(
	join(buildDir, "native-assets.ts"),
	`import { readFileSync } from "node:fs";\n${embeddedFileImports.join("")}` +
		`const embedded = <T extends object>(metadata: T, path: string) => ({ ...metadata, get contentBase64() { return readFileSync(path, "base64"); } });\n${embeddedExports.join("")}`,
);

writeFileSync(
	join(buildDir, "transformers-web-runtime.ts"),
	`import * as onnxRuntime from ${JSON.stringify(onnxRuntimeWebWasmPath)};
globalThis[Symbol.for("onnxruntime")] ??= onnxRuntime.default ?? onnxRuntime;
const transformers = await import(${JSON.stringify(patchedTransformersWebRuntimePath)});
export const { AutoModelForSequenceClassification, AutoTokenizer, Tensor, env, pipeline } = transformers;
`,
);

writeFileSync(
	join(buildDir, "cli-native.ts"),
	`import { materializeEmbeddedAssetTree, materializeEmbeddedNativeAddon, materializeEmbeddedNativeLibrary, registerNativeAssets, registerNativeTransformersBindings } from "../platform/daemon/src/runtime/update/native-runtime-assets";
import tokenizerWasmAsset from ${JSON.stringify(tokenizerWasmPath)};
import { connectorAssets, dashboardAssets, graphiqAssets, nativeAddonAssets, skillAssets, templateAssets, wasmAssets, workerAssets } from "./native-assets";
import * as transformersWebRuntime from "./transformers-web-runtime";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

process.env.SIGNET_COMPILED_NATIVE = "1";
registerNativeAssets({ connectors: connectorAssets, dashboard: dashboardAssets, graphiq: graphiqAssets, skills: skillAssets, templates: templateAssets, workers: workerAssets, wasm: wasmAssets, nativeAddons: nativeAddonAssets });
registerNativeTransformersBindings(transformersWebRuntime);
const coreAddonPath = materializeEmbeddedNativeAddon("signet-core");
if (coreAddonPath === null) throw new Error("Embedded Signet core addon is missing");
process.env.SIGNET_CORE_NATIVE_MODULE_PATH = coreAddonPath;
process.env.SIGNET_TIKTOKEN_WASM_PATH ??= tokenizerWasmAsset;
process.env.SIGNET_VERSION = process.env.SIGNET_VERSION?.trim() || ${JSON.stringify(nativeVersion)};
process.env.SIGNET_TEMPLATES_DIR ??= materializeEmbeddedAssetTree("templates") ?? "";
process.env.SIGNET_SKILLS_SOURCE ??= materializeEmbeddedAssetTree("skills") ?? "";
process.env.SIGNET_CONNECTOR_ASSETS_DIR ??= materializeEmbeddedAssetTree("connectors") ?? "";
if (!process.env.SIGNET_VEC_PATH?.trim()) {
	const sqliteVecPath = materializeEmbeddedNativeLibrary("sqlite-vec", ${JSON.stringify(sqliteVecFileName())});
	if (sqliteVecPath) process.env.SIGNET_VEC_PATH = sqliteVecPath;
}
if (!process.env.SIGNET_KEYRING_NATIVE_MODULE_PATH?.trim()) {
	const keyringAddonPath = materializeEmbeddedNativeAddon("napi-rs-keyring");
	if (keyringAddonPath) process.env.SIGNET_KEYRING_NATIVE_MODULE_PATH = keyringAddonPath;
}

// When the binary is invoked directly (curl-install + signet install,
// raw binary from PATH) without a parent process setting SIGNET_DIR,
// fall back to the binary's own install root so connector plugins
// extracted to \`<install-root>/runtime/connectors/...\` resolve. npm
// wrapper installs set this explicitly via launch.js and win the
// priority check below.
if (!process.env.SIGNET_DIR?.trim()) {
	const candidates = [
		dirname(process.execPath),
		join(dirname(process.execPath), ".."),
		join(dirname(process.execPath), "..", ".."),
	];
	for (const candidate of candidates) {
		if (existsSync(join(candidate, "runtime", "connectors"))) {
			process.env.SIGNET_DIR = candidate;
			break;
		}
	}
}
const { handoffInspectorParent } = await import("../surfaces/cli/src/lib/inspector-proxy");
handoffInspectorParent();
if (process.env.SIGNET_KEYRING_HELPER) {
	const { runSecretKeyringChild } = await import("../platform/core/src/secrets-keyring-child");
	await runSecretKeyringChild();
} else if (process.env.SIGNET_KEYRING_HELPER_SMOKE) {
	const { getSecretKeyring } = await import("../platform/core/src/secrets-keyring");
	const startedAt = Date.now();
	const keyring = getSecretKeyring("native-keyring-smoke");
	const result = await keyring.get();
	process.stdout.write(JSON.stringify({ type: "keyring-helper-smoke", elapsedMs: Date.now() - startedAt, result }) + "\\n");
} else if (process.env.SIGNET_NATIVE_SOURCE_WORKER_SMOKE) {
	const { mkdtemp, readdir, rm, writeFile } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { createNativeSourceWorker, NATIVE_SOURCE_WORKER_MAX_MESSAGE_BYTES } = await import("../platform/daemon/src/sources/providers/native-memory/native-memory-source-worker");
	const root = await mkdtemp(join(tmpdir(), "signet-native-source-smoke-"));
	const worker = createNativeSourceWorker();
	try {
		await writeFile(join(root, "a-huge.md"), "x".repeat(NATIVE_SOURCE_WORKER_MAX_MESSAGE_BYTES));
		await writeFile(join(root, "b-ok.md"), "ok");
		const source = { root, files: [{ glob: "**/*.md" as const, kind: "markdown" as const }] };
		const rejected: string[] = [];
		const continued: string[] = [];
		let page = await worker.scan({ source, cursor: null, frontier: null, pageSize: 100 });
		for (let pages = 1; ; pages++) {
			rejected.push(...page.rejected.map((item) => item.code));
			continued.push(...page.files.map((file) => file.path));
			if (page.complete || pages === 20) break;
			page = await worker.scan({ source, cursor: page.nextCursor, frontier: page.frontier, pageSize: 100 });
		}
		const countFds = async (): Promise<number | null> => {
			if (process.platform !== "linux") return null;
			return (await readdir("/proc/self/fd")).length;
		};
		const baselineFds = await countFds();
		const crashEntry = join(root, "crash-worker.mjs");
		await writeFile(
			crashEntry,
			'import { parentPort } from "node:worker_threads";\\nparentPort.postMessage({ version: 1, type: "ready" });\\nparentPort.on("message", () => process.exit(17));\\n',
		);
		const crashing = createNativeSourceWorker({ resolveEmbeddedPath: () => crashEntry, circuitCooldownMs: 1 });
		let failures = 0;
		while (failures < 30) {
			try {
				await crashing.scan({ source, cursor: null, frontier: null, pageSize: 1 });
			} catch (error) {
				if (error instanceof Error && error.message.includes("circuit is open")) {
					await Bun.sleep(2);
					continue;
				}
				failures++;
			}
		}
		await crashing.close();
		const hangingEntry = join(root, "hanging-worker.mjs");
		await writeFile(
			hangingEntry,
			'import { parentPort } from "node:worker_threads";\\nparentPort.postMessage({ version: 1, type: "ready" });\\nparentPort.on("message", () => {});\\n',
		);
		const hanging = createNativeSourceWorker({ resolveEmbeddedPath: () => hangingEntry });
		const pending = hanging.scan({ source, cursor: null, frontier: null, pageSize: 1 });
		await Bun.sleep(20);
		await hanging.cancel();
		const cancelled = await pending.then(
			() => false,
			(error: unknown) => error instanceof Error && error.message.includes("cancelled"),
		);
		await hanging.close();
		Bun.gc(true);
		await Bun.sleep(20);
		const finalFds = await countFds();
		process.stdout.write(
			JSON.stringify({
				type: "native-source-worker-smoke",
				rejected,
				continued,
				complete: page.complete,
				failures,
				cancelled,
				fdDelta: baselineFds === null || finalFds === null ? null : finalFds - baselineFds,
			}) + "\\n",
		);
	} finally {
		await worker.close();
		await rm(root, { recursive: true, force: true });
	}
} else if (process.env.SIGNET_INSPECTOR_PROXY_PUBLIC || process.env.SIGNET_INSPECTOR_PROXY_TARGET) {
	const { runInspectorProxyFromEnvironment } = await import("../surfaces/cli/src/lib/inspector-proxy");
	await runInspectorProxyFromEnvironment();
} else if (process.env.SIGNET_DREAMING_MCP_CONFIG_SMOKE) {
	const { createDreamingAcpxMcpConfig } = await import("../platform/daemon/src/dreaming/tools/acpx-mcp");
	const config = createDreamingAcpxMcpConfig({
		agentId: "native-smoke",
		passId: "native-smoke-pass",
		daemonUrl: "http://127.0.0.1:1",
	});
	try {
		process.stdout.write(readFileSync(config.path, "utf8") + "\\n");
	} finally {
		config.dispose();
	}
} else if (process.env.SIGNET_MCP_STDIO_WORKER) {
	const { runMcpStdio } = await import("../platform/daemon/src/http/mcp/stdio-runtime");
	await runMcpStdio();
} else if (process.env.SIGNET_DREAMING_TOKEN_WORKER_SMOKE) {
	const { DreamingBacklogTokenCache } = await import("../platform/daemon/src/dreaming/passes/token-cache");
	const cache = new DreamingBacklogTokenCache();
	try {
		const first = await cache.replaceExactSnapshot("native-smoke", [
			{ key: "large", revision: "large-v1", text: "x".repeat(5_000) },
		]);
		const second = await cache.replaceExactSnapshot("native-smoke", [
			{ key: "large", revision: "large-v1", text: "x".repeat(5_000) },
			{ key: "later", revision: "later-v1", text: "ok" },
		]);
		process.stdout.write(JSON.stringify({ type: "dreaming-token-count", first, second }) + "\\n");
	} finally {
		cache.stop();
	}
} else if (process.env.SIGNET_NATIVE_TOKENIZER_SMOKE) {
	const addonPath = materializeEmbeddedNativeAddon("signet-native");
	if (addonPath === null) throw new Error("native tokenizer smoke requires an embedded signet-native addon");
	const { createRequire } = await import("node:module");
	const addon = createRequire(import.meta.url)(addonPath);
	const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const directory = await mkdtemp(join(tmpdir(), "signet-native-tokenizer-smoke-"));
	try {
		const tokenizerPath = join(directory, "tokenizer.json");
		await writeFile(tokenizerPath, JSON.stringify({
			version: "1.0",
			truncation: null,
			padding: null,
			added_tokens: [],
			normalizer: null,
			pre_tokenizer: { type: "WhitespaceSplit" },
			post_processor: { type: "BertProcessing", sep: ["[SEP]", 2], cls: ["[CLS]", 1] },
			decoder: null,
			model: { type: "WordLevel", vocab: { "[UNK]": 0, "[CLS]": 1, "[SEP]": 2, alpha: 4, beta: 5 }, unk_token: "[UNK]" },
		}));
		const tokenizer = new addon.PairTokenizer(tokenizerPath, 512);
		const batch = tokenizer.encodePairs("alpha", ["beta"]);
		if (batch.batchSize !== 1 || batch.sequenceLength !== 5 ||
			JSON.stringify(batch.inputIds) !== "[1,4,2,5,2]" ||
			JSON.stringify(batch.attentionMask) !== "[1,1,1,1,1]" ||
			JSON.stringify(batch.tokenTypeIds) !== "[0,0,0,1,1]") {
			throw new Error("Native tokenizer smoke returned invalid pair tensors");
		}
		process.stdout.write(JSON.stringify({ type: "native-tokenizer", pairTokenizer: true, batchSize: batch.batchSize, sequenceLength: batch.sequenceLength }) + "\\n");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
} else if (process.env.SIGNET_RUNTIME_VERSION_SMOKE) {
	process.stdout.write(JSON.stringify({ type: "runtime-version", bun: Bun.version }) + "\\n");
} else if (process.env.SIGNET_NATIVE_WORKER_THREAD_SMOKE) {
	const { resolveEmbeddedWorkerPath } = await import("../platform/daemon/src/runtime/update/native-runtime-assets");
	const workerPath = resolveEmbeddedWorkerPath("worker-thread-smoke");
	if (workerPath === null) throw new Error("worker-thread smoke requires an embedded worker asset");
	const { Worker } = await import("node:worker_threads");
	const worker = new Worker(workerPath, { type: "module" });
	try {
		const message = await new Promise<{ readonly pid: number; readonly threadId: number }>((resolve, reject) => {
			let settled = false;
			const finish = (operation: () => void): void => {
				if (settled) return;
				settled = true;
				operation();
			};
			worker.once("message", (value: unknown) => {
				if (
					typeof value !== "object" ||
					value === null ||
					typeof (value as { pid?: unknown }).pid !== "number" ||
					typeof (value as { threadId?: unknown }).threadId !== "number"
				) {
					finish(() => reject(new Error("worker-thread smoke returned an invalid message")));
					return;
				}
				const message = value as { readonly pid: number; readonly threadId: number };
				finish(() => resolve(message));
			});
			worker.once("error", (error: unknown) => finish(() => reject(error)));
			worker.once("exit", (code: number) => {
				if (code !== 0) finish(() => reject(new Error(\`worker-thread smoke exited with code \${code}\`)));
			});
		});
		process.stdout.write(
			JSON.stringify({
				type: "worker-thread-smoke",
				parentPid: process.pid,
				workerPid: message.pid,
				workerThreadId: message.threadId,
				embeddedWorkers: Object.fromEntries(
					["projection-worker", "export-worker"].map((name) => [name, resolveEmbeddedWorkerPath(name)]),
				),
			}) + "\\n",
		);
	} finally {
		await worker.terminate();
	}
} else if (process.env.SIGNET_HEALTH_INSPECTION) {
	await import("../platform/daemon/src/harness/health/harness-health-worker");
} else if (process.env.SIGNET_DB_OWNER_WORKER) {
	const { runDbOwnerWorker } = await import("../platform/daemon/src/db/owner/db-owner-worker");
	runDbOwnerWorker();
} else if (process.env.SIGNET_INSTALL_HARNESS) {
	const { runHarnessInstallWorker } = await import("../platform/daemon/src/harness/install/harness-install-worker");
	await runHarnessInstallWorker();
} else if (process.env.SIGNET_DB_OWNER_CLIENT_SMOKE) {
	const dbPath = process.env.SIGNET_DB_OWNER_DB_PATH;
	if (!dbPath) throw new Error("DB owner client smoke requires SIGNET_DB_OWNER_DB_PATH");
	const { resolveEmbeddedWorkerPath } = await import("../platform/daemon/src/runtime/update/native-runtime-assets");
	if (resolveEmbeddedWorkerPath("db-owner-worker") === null) {
		throw new Error("DB owner client smoke requires embedded db-owner-worker asset");
	}
	const { createDbOwnerClient } = await import("../platform/daemon/src/db/owner/client");
	const client = createDbOwnerClient({ dbPath });
	try {
		await client.initialize();
		const handle = client.submit<readonly { readonly value: number }[]>(
			{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
			// The compiled client launches a nested copy of this binary as its
			// owner. Allow slow macOS Intel runners to finish startup before the
			// query deadline expires.
			{ operation: "native.client-smoke", lane: "read", deadlineMs: 30_000 },
		);
		const result = await handle.result;
		process.stdout.write(\`\${JSON.stringify({ type: "client-result", result })}\\n\`);
	} finally {
		await client.close();
	}
} else if (process.env.SIGNET_DB_OWNER_DB_PATH) {
	const { runDbOwnerWorker } = await import("../platform/daemon/src/db/owner/db-owner-worker");
	runDbOwnerWorker();
} else if (process.env.SIGNET_DATABASE_INTEGRITY_DB_PATH) {
	const { runDatabaseIntegrityWorker } = await import("../platform/daemon/src/db/integrity/database-integrity-worker");
	runDatabaseIntegrityWorker();
} else if (process.env.SIGNET_TRANSCRIPT_RECOVERY_PROCESS === "supervisor") {
	await import("../platform/daemon/src/transcripts/recovery/transcript-recovery-supervisor");
} else if (process.env.SIGNET_TRANSCRIPT_RECOVERY_PROCESS === "child") {
	await import("../platform/daemon/src/transcripts/recovery/transcript-recovery-child");
} else {
	await import("../surfaces/cli/src/cli.ts");
}
`,
);

runBunBuild([
	"--compile",
	"--bytecode",
	"--format=esm",
	`--target=${compileTargetFor(platformKey)}`,
	"--outfile",
	outfile,
	...nativeExternalArgs,
	".native-build/cli-native.ts",
]);

const binaryBytes = statSync(outfile).size;
if (binaryBytes > NATIVE_BINARY_MAX_BYTES) {
	throw new Error(
		`${binaryName} is ${binaryBytes} bytes; installed updaters refuse binaries above ${NATIVE_BINARY_MAX_BYTES} bytes`,
	);
}

recordShippedPackages("native", shipped);
console.log(`Built native Bun executable: ${outfile} (${binaryBytes} bytes)`);

if (!process.env.SIGNET_NATIVE_PLATFORM) {
	const localName = platform() === "win32" ? "signet.exe" : "signet";
	const localPath = join(outDir, localName);
	copyFileSync(outfile, localPath);
	if (platform() !== "win32") chmodSync(localPath, 0o755);
	console.log(`Updated local smoke binary: ${localPath}`);
}
