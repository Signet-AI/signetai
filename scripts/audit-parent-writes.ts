import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { command, finish, historicalContent, removalStep, root } from "./core-guardrails.ts";

const siteSchema = z.object({ path: z.string(), call: z.string(), step: removalStep });
const ledgerSchema = z.object({ sites: z.array(siteSchema) });
const seedSchema = z.array(z.object({ path: z.string(), call: z.string(), count: z.number().int().positive() }));
type Site = z.infer<typeof siteSchema>;
interface Source {
	readonly path: string;
	readonly content: string;
}

function key(site: Pick<Site, "path" | "call">): string {
	return `${site.path}::${site.call.replace(/\s/g, "")}`;
}

function counts(sites: readonly Pick<Site, "path" | "call">[]): Map<string, number> {
	const result = new Map<string, number>();
	for (const site of sites) result.set(key(site), (result.get(key(site)) ?? 0) + 1);
	return result;
}

export function scanParentWrites(sources: readonly Source[]): readonly Pick<Site, "path" | "call">[] {
	const sites: Pick<Site, "path" | "call">[] = [];
	for (const source of sources) {
		const file = ts.createSourceFile(source.path, source.content, ts.ScriptTarget.Latest, true);
		const visit = (node: ts.Node): void => {
			if (ts.isCallExpression(node)) {
				const expr = node.expression;
				const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : "";
				if (["withWriteTx", "withWriteTxAsync", "runWriteTxAsync"].includes(name)) {
					sites.push({ path: source.path, call: expr.getText(file) });
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(file);
	}
	return sites;
}

export function auditParentWrites(
	sources: readonly Source[],
	ledger: readonly Site[],
	baseline: readonly Pick<Site, "path" | "call">[],
): readonly string[] {
	const allowed = counts(ledger);
	const frozen = counts(baseline);
	const forwarding = "platform/daemon/src/db/owner/accessor.ts::accessor.withWriteTxAsync";
	allowed.set(forwarding, (allowed.get(forwarding) ?? 0) + 1);
	frozen.set(forwarding, (frozen.get(forwarding) ?? 0) + 1);
	const actual = counts(scanParentWrites(sources));
	const violations: string[] = [];
	for (const [site, count] of actual)
		if (count > (allowed.get(site) ?? 0)) violations.push(`Unledgered parent writes: ${site} (${count})`);
	for (const [site, count] of allowed)
		if (count > (frozen.get(site) ?? 0)) violations.push(`Parent writes ledger grew: ${site} (${count})`);
	return violations;
}

if (import.meta.main) {
	const path = "scripts/database-parent-writes-ledger.json";
	const ledger = ledgerSchema.parse(JSON.parse(readFileSync(resolve(root, path), "utf8"))).sites;
	const paths = command([
		"git",
		"ls-files",
		"--cached",
		"--others",
		"--exclude-standard",
		"platform/daemon/src/**/*.ts",
	])
		.trim()
		.split("\n")
		.filter((p) => p && !/(\.test\.|\/test[\/-]|__tests__)/.test(p));
	const sources = paths.map((path) => ({ path, content: readFileSync(resolve(root, path), "utf8") }));
	const history = historicalContent(path);
	const baseline =
		history === undefined
			? seedSchema
					.parse(JSON.parse(readFileSync(resolve(root, "scripts/database-parent-writes-seed.json"), "utf8")))
					.flatMap(({ path, call, count }) => Array.from({ length: count }, () => ({ path, call })))
			: ledgerSchema.parse(JSON.parse(history)).sites;
	finish(auditParentWrites(sources, ledger, baseline));
}
