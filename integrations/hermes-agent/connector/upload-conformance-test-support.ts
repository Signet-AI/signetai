import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { spawnHidden } from "../../../platform/core/src/child-process";
import fixture from "../../../tests/fixtures/connector-conformance.json";

export function registerPythonUploadConformance(partition: 0 | 1): void {
	test(`Python upload resume conformance partition ${partition}`, async () => {
		const cases = fixture.uploads.filter((_, index) => index % 2 === partition);
		expect(cases.length).toBeGreaterThan(0);
		for (const entry of cases) {
			const child = spawnHidden(
				process.execPath,
				[resolve(import.meta.dir, "../../../tests/support/upload-resume-conformance.ts"), "python", entry.name],
				{ cwd: resolve(import.meta.dir, "../../.."), env: process.env, stdio: ["ignore", "pipe", "pipe"] },
			);
			const { output, error, exit } = await new Promise<{
				output: string;
				error: string;
				exit: number | null;
			}>((accept, reject) => {
				let output = "";
				let error = "";
				child.stdout.setEncoding("utf8");
				child.stderr.setEncoding("utf8");
				child.stdout.on("data", (chunk: string) => {
					output += chunk;
				});
				child.stderr.on("data", (chunk: string) => {
					error += chunk;
				});
				child.once("error", reject);
				child.once("close", (exit) => accept({ output, error, exit }));
			});
			expect({ name: entry.name, exit, output, error }).toMatchObject({ name: entry.name, exit: 0 });
			console.log(output.trim());
		}
	}, 120_000);
}
