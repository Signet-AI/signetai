import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type ShippedPackage, packagesFromMetafile, recordShippedPackages } from "../../scripts/shipped-packages";
import { EXTERNAL_BUN, EXTERNAL_NODE } from "./build-externals";

const ALIAS: Record<string, string> = {
	sharp: "./src/inference/embeddings/sharp-shim.ts",
};

const targets: Array<{
	entrypoint: string;
	outfile: string;
}> = [
	{ entrypoint: "./src/daemon.ts", outfile: "./dist/daemon.js" },
	{ entrypoint: "./src/http/mcp/mcp-stdio.ts", outfile: "./dist/mcp-stdio.js" },
	{ entrypoint: "./src/index.ts", outfile: "./dist/index.js" },
	{ entrypoint: "../core/src/secrets-keyring-child.ts", outfile: "./dist/secrets-keyring-child.js" },
	{ entrypoint: "./src/workers/synthesis/synthesis-render-worker.ts", outfile: "./dist/synthesis-render-worker.js" },
	{ entrypoint: "./src/db/integrity/database-integrity-worker.ts", outfile: "./dist/database-integrity-worker.js" },
	{ entrypoint: "./src/db/owner/db-owner-worker.ts", outfile: "./dist/db-owner-worker.js" },
	{
		entrypoint: "./src/sources/providers/native-memory/native-memory-source-worker.ts",
		outfile: "./dist/native-memory-source-worker.js",
	},
	{ entrypoint: "./src/inference/embeddings/embedding-worker.ts", outfile: "./dist/embedding-worker.js" },
	{ entrypoint: "./src/harness/install/harness-install-worker.ts", outfile: "./dist/harness-install-worker.js" },
	{ entrypoint: "./src/harness/health/harness-health-worker.ts", outfile: "./dist/harness-health-worker.js" },
	{ entrypoint: "./src/embeddings/vectors/projection-worker.ts", outfile: "./dist/projection-worker.js" },
	{ entrypoint: "./src/embeddings/vectors/export-worker.ts", outfile: "./dist/export-worker.js" },
	{ entrypoint: "./src/transcripts/content/content-compute-worker.ts", outfile: "./dist/content-compute-worker.js" },
	{ entrypoint: "./src/inference/providers/dreaming-token-worker.ts", outfile: "./dist/dreaming-token-worker.js" },
	{ entrypoint: "./src/inference/providers/pi-agent-worker.ts", outfile: "./dist/pi-agent-worker.js" },
	{
		entrypoint: "./src/transcripts/recovery/transcript-recovery-child.ts",
		outfile: "./dist/transcript-recovery-child.js",
	},
	{
		entrypoint: "./src/transcripts/recovery/transcript-recovery-supervisor.ts",
		outfile: "./dist/transcript-recovery-supervisor.js",
	},
];

const forceNodeBuild = process.env.FORCE_NODE_BUILD === "1";
const profileBuild = process.env.SIGNET_DAEMON_PROFILE === "1" || process.argv.includes("--profile");
if (!profileBuild) {
	for (const target of targets) rmSync(`${target.outfile}.map`, { force: true });
}
const isBun = typeof Bun !== "undefined" && !forceNodeBuild;
let ok = true;
const shipped: ShippedPackage[] = [];

if (isBun) {
	for (const { entrypoint, outfile } of targets) {
		const result = await Bun.build({
			entrypoints: [entrypoint],
			outdir: ".",
			naming: {
				entry: outfile,
				asset: "dist/[name].[ext]",
			},
			target: "bun",
			format: "esm",
			external: EXTERNAL_BUN,
			alias: ALIAS,
			sourcemap: profileBuild ? "external" : "none",
			metafile: true,
		});

		if (!result.success) {
			console.error(`Build failed: ${entrypoint}`);
			for (const log of result.logs) {
				console.error(log);
			}
			ok = false;
		} else {
			shipped.push(...packagesFromMetafile(result.metafile, process.cwd()));
			const size = result.outputs[0]?.size ?? 0;
			const mb = (size / 1024 / 1024).toFixed(1);
			console.log(`  ${outfile}  ${mb} MB`);
		}
	}
} else {
	const { build } = await import("esbuild");

	for (const { entrypoint, outfile } of targets) {
		try {
			const result = await build({
				entryPoints: [entrypoint],
				bundle: true,
				outfile,
				platform: "node",
				target: "node20",
				external: EXTERNAL_NODE,
				alias: ALIAS,
				loader: { ".wasm": "file" },
				assetNames: "[name]",
				format: "esm",
				sourcemap: profileBuild ? "external" : false,
				banner: {
					js: 'import { createRequire as __createRequire } from "module"; const require = __createRequire(import.meta.url);',
				},
				logLevel: "warning",
				metafile: true,
			});
			shipped.push(...packagesFromMetafile(result.metafile, process.cwd()));

			const { statSync } = await import("node:fs");
			const size = statSync(outfile).size;
			const mb = (size / 1024 / 1024).toFixed(1);
			console.log(`  ${outfile}  ${mb} MB`);
		} catch (err) {
			console.error(`Build failed: ${entrypoint}`);
			console.error(err);
			ok = false;
		}
	}
}

if (!ok) process.exit(1);
const bindingDirectory = join(import.meta.dir, "../core/binding");
const coreAddons = readdirSync(bindingDirectory).filter(
	(entry) => entry.startsWith("signet-core.") && entry.endsWith(".node"),
);
if (coreAddons.length === 0) throw new Error("Core binding is missing; run bun scripts/build-core-binding.ts");
mkdirSync(join(import.meta.dir, "dist"), { recursive: true });
for (const addon of coreAddons) copyFileSync(join(bindingDirectory, addon), join(import.meta.dir, "dist", addon));
recordShippedPackages("daemon", shipped);
