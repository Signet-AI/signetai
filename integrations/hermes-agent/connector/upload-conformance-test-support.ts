import { expect, test } from "bun:test";
import { resolve } from "node:path";
import fixture from "../../../tests/fixtures/connector-conformance.json";

export function registerPythonUploadConformance(partition: 0 | 1): void {
	test(`Python upload resume conformance partition ${partition}`, async () => {
		const cases = fixture.uploads.filter((_, index) => index % 2 === partition);
		expect(cases.length).toBeGreaterThan(0);
		for (const entry of cases) {
			const child = Bun.spawn(
				[
					process.execPath,
					resolve(import.meta.dir, "../../../tests/support/upload-resume-conformance.ts"),
					"python",
					entry.name,
				],
				{ cwd: resolve(import.meta.dir, "../../.."), env: process.env, stdout: "pipe", stderr: "pipe" },
			);
			const [output, error, exit] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect({ name: entry.name, exit, output, error }).toMatchObject({ name: entry.name, exit: 0 });
			console.log(output.trim());
		}
	}, 120_000);
}
