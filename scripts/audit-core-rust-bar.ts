import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { finish, metadata, root } from "./core-guardrails.ts";

const boundaries = new Set(["signet-core-sqlite", "signet-core-ffi", "signet-core-napi"]);

export function auditRustBar(name: string, source: string, manifest: string): readonly string[] {
	if (boundaries.has(name)) return [];
	const violations: string[] = [];
	if (!/^\s*#!\s*\[\s*forbid\s*\(\s*unsafe_code\s*\)\s*\]/m.test(source))
		violations.push(`${name} lacks #![forbid(unsafe_code)]`);
	if (!/\[lints\]\s*workspace\s*=\s*true/.test(manifest) || /unsafe_code\s*=/.test(manifest))
		violations.push(`${name} must inherit workspace lints without an unsafe override`);
	return violations;
}

if (import.meta.main) {
	const data = metadata();
	const schema = z.object({
		workspace: z.object({
			lints: z.object({
				rust: z.object({ unsafe_code: z.literal("forbid") }),
				clippy: z.object({ all: z.object({ level: z.literal("deny"), priority: z.literal(-1) }) }),
			}),
		}),
	});
	const violations: string[] = schema.safeParse(
		Bun.TOML.parse(readFileSync(resolve(root, "platform/core/Cargo.toml"), "utf8")),
	).success
		? []
		: ["Core workspace must forbid unsafe_code and deny all Clippy warnings"];
	for (const pkg of data.packages.filter((pkg) => data.workspace_members.includes(pkg.id))) {
		violations.push(
			...auditRustBar(
				pkg.name,
				readFileSync(resolve(dirname(pkg.manifest_path), "src/lib.rs"), "utf8"),
				readFileSync(pkg.manifest_path, "utf8"),
			),
		);
	}
	finish(violations);
}
