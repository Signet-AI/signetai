import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

export const root = resolve(import.meta.dir, "..");
export const frozenCoreBase = "da4988dac617f5fd06c3658527d5be7b7e52aec9";
export const removalStep = z.enum(["2.1", "2.2", "2.3", "2.4", "2.5", "2.6", "2.7", "2.8", "2.9", "2.10"]);
export const ledgerSchema = z.record(z.string(), removalStep);
export type Ledger = z.infer<typeof ledgerSchema>;
export const metadataSchema = z.object({
	packages: z.array(z.object({
		id: z.string(), name: z.string(), manifest_path: z.string(),
	})),
	workspace_members: z.array(z.string()),
	resolve: z.object({ nodes: z.array(z.object({
		id: z.string(), dependencies: z.array(z.string()), features: z.array(z.string()),
	})) }),
});
export type Metadata = z.infer<typeof metadataSchema>;

export function command(args: readonly string[], cwd = root): string {
	const result = Bun.spawnSync({ cmd: [...args], cwd, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr) || args.join(" "));
	return new TextDecoder().decode(result.stdout);
}

export function metadata(): Metadata {
	return metadataSchema.parse(JSON.parse(command([
		"cargo", "metadata", "--locked", "--format-version", "1", "--manifest-path", "platform/core/Cargo.toml",
	])));
}

export function closure(data: Metadata, start: string): ReadonlySet<string> {
	const seen = new Set<string>();
	const visit = (id: string): void => {
		if (seen.has(id)) return;
		seen.add(id);
		const node = data.resolve.nodes.find((entry) => entry.id === id);
		if (node === undefined) throw new Error(`Missing Cargo resolve node ${id}`);
		for (const dependency of node.dependencies) visit(dependency);
	};
	visit(start);
	return seen;
}

export function readLedger(name: string): Ledger {
	return ledgerSchema.parse(JSON.parse(readFileSync(resolve(root, "scripts", name), "utf8")));
}

export function checkLedger(current: Ledger, frozen: ReadonlySet<string>): readonly string[] {
	return Object.keys(current).filter((path) => !frozen.has(path)).map((path) => `Exception ledger grew: ${path}`);
}

export function frozenFiles(prefix: string): readonly string[] {
	return command(["git", "ls-tree", "-r", "--name-only", frozenCoreBase, "--", prefix]).trim().split("\n").filter(Boolean);
}

export function finish(violations: readonly string[]): void {
	for (const violation of violations) console.error(violation);
	if (violations.length > 0) process.exitCode = 1;
	else console.log("Core guardrail passed");
}
