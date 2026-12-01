import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Vite loads the dashboard config under its Node build runtime", () => {
	const result = spawnSync(
		"node",
		[
			"--input-type=module",
			"-e",
			`import { loadConfigFromFile } from "vite";
const loaded = await loadConfigFromFile({ command: "build", mode: "production" }, ${JSON.stringify(join(import.meta.dir, "vite.config.ts"))}, ${JSON.stringify(import.meta.dir)}, "error");
if (!loaded?.config || loaded.config.define?.["import.meta.env.VITE_ONBOARDING_PREVIEW"] !== "false") process.exitCode = 1;`,
		],
		{ cwd: import.meta.dir, encoding: "utf8", timeout: 30_000 },
	);
	expect(result.error).toBeUndefined();
	expect(result.status).toBe(0);
});

test("the production build records stylesheet, worker and script packages it ships", () => {
	const out = mkdtempSync(join(tmpdir(), "signet-dashboard-build-"));
	const record = join(import.meta.dir, "../../dist/shipped-packages/dashboard.json");
	rmSync(record, { force: true });
	try {
		const result = spawnSync(process.execPath, ["x", "vite", "build", "--outDir", out, "--logLevel", "error"], {
			cwd: import.meta.dir,
			encoding: "utf8",
			timeout: 180_000,
		});
		expect(result.status).toBe(0);
		const recorded: unknown = JSON.parse(readFileSync(record, "utf8"));
		const names = Array.isArray(recorded)
			? recorded.flatMap((item: unknown) =>
					typeof item === "object" && item !== null && "name" in item ? [item.name] : [],
				)
			: [];
		expect(names).toEqual(expect.arrayContaining(["tw-animate-css", "tailwindcss", "d3-force", "react"]));
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
}, 200_000);
