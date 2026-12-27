import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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

test("editing another agent.yaml under agents/ does not reapply the workspace configuration", async () => {
	const nested = "agents/worker/agent.yaml";
	const daemon = await OrgDaemon.create(async ({ workspace }) => {
		await mkdir(join(workspace, "agents/worker"), { recursive: true });
		await writeFile(join(workspace, nested), "name: worker\n");
	});
	try {
		const applied = () => daemon.stdout.split("Telemetry disabled from configuration").length - 1;
		await writeFile(join(daemon.workspace, nested), "name: worker\ndescription: edited\n");
		await until(
			async () => /File changed.*agents\/worker\/agent\.yaml/.test(daemon.stdout),
			"nested edit seen",
			10_000,
		);
		await Bun.sleep(500);
		expect(applied()).toBe(0);
		const file = join(daemon.workspace, "agent.yaml");
		await writeFile(file, `${await readFile(file, "utf8")}# edited\n`);
		await until(async () => applied() === 1, "workspace edit applied", 10_000);
	} finally {
		await daemon.dispose();
	}
}, 120_000);
