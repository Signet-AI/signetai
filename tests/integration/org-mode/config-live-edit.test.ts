import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OrgDaemon } from "./daemon";
import { record, request, until } from "./http";

test("an accepted edit after a rejected one applies telemetry and auth again", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const file = join(daemon.workspace, "agent.yaml");
		const good = await readFile(file, "utf8");
		const count = (line: string) => daemon.stdout.split(line).length - 1;
		const telemetryApplied = async (times: number) =>
			until(async () => count("Telemetry disabled from configuration") >= times, `telemetry applied ${times}`, 10_000);
		const valid = async (expected: boolean) =>
			until(
				async () => record(record((await request(daemon.origin, "/health")).body).config).valid === expected,
				`config valid: ${expected}`,
				10_000,
			);
		const edited = `${good}# edited\n`;
		await writeFile(file, edited);
		await telemetryApplied(1);
		await writeFile(file, good.replace("search:\n", "search:\n  min_score: 2\n"));
		await valid(false);
		expect(count("Telemetry disabled from configuration")).toBe(1);
		await writeFile(file, edited);
		await valid(true);
		await telemetryApplied(2);
		expect(count("Auth config reloaded from disk")).toBeGreaterThanOrEqual(2);
	} finally {
		await daemon.dispose();
	}
}, 120_000);
