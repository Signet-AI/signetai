import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const output = resolve(import.meta.dir, "dist");
const bundleInputs = resolve(import.meta.dir, ".bundle-inputs");
await rm(output, { recursive: true, force: true });
await rm(bundleInputs, { recursive: true, force: true });
await mkdir(bundleInputs, { recursive: true });

type Outputs = Record<string, { readonly inputs: Record<string, object> }>;

async function recordInputs(name: string, outputs: Outputs): Promise<void> {
	await writeFile(join(bundleInputs, `${name}.json`), `${JSON.stringify({ outputs }, null, "\t")}\n`);
}

function packageInputs(metafile: {
	readonly outputs: Record<string, { readonly inputs: Record<string, unknown> }>;
}): Outputs {
	return Object.fromEntries(
		Object.entries(metafile.outputs).map(([file, info]) => [
			file,
			{
				inputs: Object.fromEntries(
					Object.keys(info.inputs).map((input) => [relative(import.meta.dir, resolve(process.cwd(), input)), {}]),
				),
			},
		]),
	);
}

const external = ["react", "zod", "@signet/core/*"];
const browser = await Bun.build({
	entrypoints: [
		"./src/index.ts",
		"./src/errors.ts",
		"./src/transport.ts",
		"./src/react.tsx",
		"./src/ai-sdk.ts",
		"./src/openai.ts",
	].map((path) => resolve(import.meta.dir, path)),
	outdir: output,
	target: "browser",
	splitting: true,
	external,
	metafile: true,
});
if (!browser.success || !browser.metafile) throw new AggregateError(browser.logs, "SDK browser build failed");
await recordInputs("browser", packageInputs(browser.metafile));

const transpiler = new Bun.Transpiler({ target: "node", loader: "ts" });
const lifecycle = await Bun.build({
	entrypoints: [resolve(import.meta.dir, "src/hook-lifecycle.ts")],
	outdir: output,
	target: "node",
	metafile: true,
});
if (!lifecycle.success || !lifecycle.metafile)
	throw new AggregateError(lifecycle.logs, "SDK hook lifecycle build failed");
await recordInputs("lifecycle", packageInputs(lifecycle.metafile));

const transpiled: Outputs = { "./node.js": { inputs: { "src/node.ts": {} } } };
await mkdir(join(output, "node"), { recursive: true });
await writeFile(
	join(output, "node.js"),
	transpiler.transformSync(await readFile(resolve(import.meta.dir, "src/node.ts"), "utf8")),
);
for (const file of await readdir(resolve(import.meta.dir, "src/node"))) {
	if (!file.endsWith(".ts")) continue;
	const name = file.replace(/\.ts$/, ".js");
	await writeFile(
		join(output, "node", name),
		transpiler.transformSync(await readFile(resolve(import.meta.dir, "src/node", file), "utf8")),
	);
	transpiled[`./node/${name}`] = { inputs: { [`src/node/${file}`]: {} } };
}
await recordInputs("node", transpiled);
