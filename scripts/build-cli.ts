import { copyFileSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const output = join(root, "surfaces/cli/dist");
const result = await Bun.build({
	entrypoints: [join(root, "surfaces/cli/src/cli.ts")],
	outdir: output,
	target: "node",
	external: ["better-sqlite3", "@napi-rs/keyring"],
});
if (!result.success) {
	for (const log of result.logs) console.error(log);
	process.exit(1);
}
const binding = join(root, "platform/core/binding");
const addons = readdirSync(binding).filter((entry) => entry.startsWith("signet-core.") && entry.endsWith(".node"));
if (addons.length === 0) throw new Error("CLI runtime requires the Signet core addon; run build:core-binding first");
mkdirSync(output, { recursive: true });
for (const addon of addons) {
	const destination = join(output, addon);
	const staged = `${destination}.${process.pid}.new`;
	try {
		copyFileSync(join(binding, addon), staged);
		renameSync(staged, destination);
	} finally {
		rmSync(staged, { force: true });
	}
}
console.log(`Built CLI runtime in ${output}`);
