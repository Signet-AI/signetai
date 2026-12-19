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

export const relocationSchema = z.record(z.string(), z.string());
export type Relocations = Readonly<Record<string, string>>;

export function readLedger(name: string, relocations: Relocations = {}): Ledger {
	const current = ledgerSchema.parse(JSON.parse(readFileSync(resolve(root, "scripts", name), "utf8")));
	const historical = historicalContent(`scripts/${name}`);
	if (historical !== undefined) {
		const previous = ledgerSchema.parse(JSON.parse(historical));
		const growth = checkLedger(current, new Set(Object.keys(previous)), relocations);
		if (growth.length > 0) throw new Error(growth.join("\n"));
	}
	return current;
}

export function allowedLedgerEntries(name: string, seed: () => ReadonlySet<string>): ReadonlySet<string> {
	const historical = historicalContent(`scripts/${name}`);
	return historical === undefined ? seed() : new Set(Object.keys(ledgerSchema.parse(JSON.parse(historical))));
}

export function checkLedger(
	current: Ledger,
	frozen: ReadonlySet<string>,
	relocations: Relocations = {},
): readonly string[] {
	const claimed = new Set<string>();
	return Object.keys(current)
		.filter((entry) => !frozen.has(entry))
		.filter((entry) => {
			const origin = relocations[entry];
			if (origin === undefined || !frozen.has(origin) || current[origin] !== undefined || claimed.has(origin)) {
				return true;
			}
			claimed.add(origin);
			return false;
		})
		.map((entry) => `Exception ledger grew: ${entry}`);
}

export function functionSignature(source: string, name: string): string | undefined {
	const start = new RegExp(`\\bfn ${name}\\s*[<(]`).exec(source)?.index;
	if (start === undefined) return undefined;
	let depth = 0;
	for (let index = start; index < source.length; index += 1) {
		const char = source[index];
		if (char === "(" || char === "<" || char === "[") depth += 1;
		if (char === ")" || char === "]" || (char === ">" && source[index - 1] !== "-")) depth -= 1;
		if ((char === "{" || char === ";") && depth === 0) {
			return source
				.slice(start, index)
				.replace(/\s+/g, " ")
				.replace(/\s*([(),<>:&[\]])\s*/g, "$1")
				.replace(/,([)>\]])/g, "$1")
				.trim();
		}
	}
	return undefined;
}

function entrySymbol(entry: string): { readonly path: string; readonly name: string } | undefined {
	const separator = entry.indexOf("::");
	return separator < 0 ? undefined : { path: entry.slice(0, separator), name: entry.slice(separator + 2) };
}

export function checkRelocations(
	relocations: Relocations,
	frozen: ReadonlySet<string>,
	base: (path: string) => string | undefined,
	head: (path: string) => string | undefined,
): readonly string[] {
	return Object.entries(relocations).flatMap(([destination, origin]) => {
		if (frozen.has(destination) || !frozen.has(origin)) return [`Stale relocation: ${origin} -> ${destination}`];
		const from = entrySymbol(origin);
		const to = entrySymbol(destination);
		const before = from === undefined ? undefined : functionSignature(base(from.path) ?? "", from.name);
		const after = to === undefined ? undefined : functionSignature(head(to.path) ?? "", to.name);
		return before !== undefined && before === after
			? []
			: [`Relocation does not preserve the signature: ${origin} -> ${destination}`];
	});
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
