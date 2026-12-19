import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

export const root = resolve(import.meta.dir, "..");
export const frozenCoreBase = "54d5c526b";
export const removalStep = z.enum(["2.1", "2.2", "2.3", "2.4", "2.5", "2.6", "2.7", "2.8", "2.9", "2.10"]);
export const ledgerSchema = z.record(z.string(), removalStep);
export type Ledger = z.infer<typeof ledgerSchema>;
export const metadataSchema = z.object({
	packages: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			manifest_path: z.string(),
		}),
	),
	workspace_members: z.array(z.string()),
	resolve: z.object({
		nodes: z.array(
			z.object({
				id: z.string(),
				dependencies: z.array(z.string()),
				features: z.array(z.string()),
			}),
		),
	}),
});
export type Metadata = z.infer<typeof metadataSchema>;

export function command(args: readonly string[], cwd = root, input?: string): string {
	const result = Bun.spawnSync({
		cmd: [...args],
		cwd,
		stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr) || args.join(" "));
	return new TextDecoder().decode(result.stdout);
}

export function metadata(manifest = "platform/core/Cargo.toml"): Metadata {
	return metadataSchema.parse(
		JSON.parse(command(["cargo", "metadata", "--locked", "--format-version", "1", "--manifest-path", manifest])),
	);
}

export function workspaceMetadata(): readonly Metadata[] {
	const manifests = command(["git", "ls-files", "--cached", "--others", "--exclude-standard", "**/Cargo.toml"])
		.trim()
		.split("\n")
		.filter(Boolean);
	const known = new Set<string>();
	const workspaces: Metadata[] = [];
	for (const manifest of manifests.sort((a, b) => a.length - b.length)) {
		if (known.has(resolve(root, manifest))) continue;
		const data = metadata(manifest);
		workspaces.push(data);
		for (const pkg of data.packages) known.add(pkg.manifest_path);
	}
	return workspaces;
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

export function historicalContent(path: string): string | undefined {
	const base = process.env.BASE_SHA ?? command(["git", "merge-base", "origin/main", "HEAD"]).trim();
	command(["git", "rev-parse", "--verify", `${base}^{commit}`]);
	const exists = command(["git", "ls-tree", "--name-only", base, "--", path]).trim();
	return exists.length === 0 ? undefined : command(["git", "show", `${base}:${path}`]);
}

export function readLedger(name: string): Ledger {
	const current = ledgerSchema.parse(JSON.parse(readFileSync(resolve(root, "scripts", name), "utf8")));
	const historical = historicalContent(`scripts/${name}`);
	if (historical !== undefined) {
		const previous = ledgerSchema.parse(JSON.parse(historical));
		const growth = checkLedger(current, new Set(Object.keys(previous)));
		if (growth.length > 0) throw new Error(growth.join("\n"));
	}
	return current;
}

export function allowedLedgerEntries(name: string, seed: () => ReadonlySet<string>): ReadonlySet<string> {
	const historical = historicalContent(`scripts/${name}`);
	return historical === undefined ? seed() : new Set(Object.keys(ledgerSchema.parse(JSON.parse(historical))));
}

function ledgerSymbol(entry: string): string | undefined {
	const separator = entry.indexOf("::");
	return separator < 0 ? undefined : entry.slice(separator);
}

export function checkLedger(current: Ledger, frozen: ReadonlySet<string>): readonly string[] {
	const vacated = [...frozen].filter((entry) => current[entry] === undefined);
	return Object.keys(current)
		.filter((entry) => !frozen.has(entry))
		.filter((entry) => {
			const symbol = ledgerSymbol(entry);
			const moved = symbol === undefined ? -1 : vacated.findIndex((origin) => ledgerSymbol(origin) === symbol);
			if (moved >= 0) vacated.splice(moved, 1);
			return moved < 0;
		})
		.map((entry) => `Exception ledger grew: ${entry}`);
}

export function frozenFiles(prefix: string): readonly string[] {
	return command(["git", "ls-tree", "-r", "--name-only", frozenCoreBase, "--", prefix])
		.trim()
		.split("\n")
		.filter(Boolean);
}

export function finish(violations: readonly string[]): void {
	for (const violation of violations) console.error(violation);
	if (violations.length > 0) process.exitCode = 1;
	else console.log("Core guardrail passed");
}
