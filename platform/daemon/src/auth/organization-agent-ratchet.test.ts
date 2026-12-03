import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../..");
const scanned = [
	"platform/daemon/src/auth",
	"platform/daemon/src/mcp",
	"platform/daemon/src/runtime/operator/jobs-owner.ts",
	"platform/daemon/src/runtime/operator/settings.ts",
	"platform/daemon/src/runtime/operator/jobs.ts",
	"platform/daemon/src/runtime/operator/logs.ts",
	"platform/daemon/src/workspace/organization-upgrade-contract.ts",
	"platform/daemon/src/workspace/conversion-owner.ts",
	"surfaces/dashboard/src/components/organization",
	"surfaces/dashboard/src/lib/organization-upgrade.ts",
];
const allowed = [/variant=\{?[^\n]*"default"/, /variant="default"/, /^(export )?const LOCAL_[A-Z_]+ = "default";$/];

function files(path: string): string[] {
	const absolute = join(root, path);
	if (!existsSync(absolute)) return [];
	if (statSync(absolute).isFile()) return [absolute];
	return readdirSync(absolute).flatMap((name) => files(join(path, name)));
}

describe("organization agent ratchet", () => {
	test("organization code reads the organization agent column instead of the default literal", () => {
		const offenders: string[] = [];
		for (const file of scanned.flatMap(files)) {
			if (!/\.(ts|tsx)$/.test(file) || /\.test\.(ts|tsx)$/.test(file)) continue;
			const lines = readFileSync(file, "utf8").split("\n");
			lines.forEach((line, index) => {
				if (!/["'`]default["'`]|id\s*=\s*'default'/.test(line)) return;
				if (allowed.some((pattern) => pattern.test(line))) return;
				offenders.push(`${relative(root, file)}:${index + 1}: ${line.trim()}`);
			});
		}
		expect(offenders).toEqual([]);
	});
});
