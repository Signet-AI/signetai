import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveWorkspaceLayout } from "../../../platform/core/src/workspace-layout";
import {
	bodyText,
	login,
	memoryMarker,
	password,
	personalDaemon,
	seedPersonalWorkspace,
	socketRequest,
	waitConverted,
} from "./conversion-support";
import type { OrgDaemon } from "./daemon";
import { record, request, success } from "./http";

async function manualSnapshot(daemon: OrgDaemon): Promise<string> {
	const snapshot = join(daemon.root, `snapshot-${crypto.randomUUID()}`);
	await mkdir(join(snapshot, "data"), { recursive: true });
	const copy = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
	copy.exec(`VACUUM INTO '${join(snapshot, "data/signet.db").replaceAll("'", "''")}'`);
	copy.close();
	await writeFile(join(snapshot, "agent.yaml"), "version: 1\n");
	await writeFile(join(snapshot, "workspace-layout.json"), JSON.stringify({ version: 2 }));
	return snapshot;
}

async function mode(daemon: OrgDaemon): Promise<unknown> {
	return record((await request(daemon.origin, "/api/mode")).body).mode;
}

test("an unsupervised daemon converts and reverts in process without a restart", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const pid = record((await request(daemon.origin, "/health")).body).pid;
		const snapshot = await manualSnapshot(daemon);
		const prepared = record((await socketRequest(daemon, "/api/org/convert/prepare", "POST", { snapshot })).body);
		const jobId = String(prepared.jobId);
		const committed = await socketRequest(daemon, `/api/org/convert/${jobId}/commit`, "POST", {
			setupToken: prepared.setupToken,
			organizationName: "Live Co",
			admin: { username: "alice", displayName: "Alice", password },
			hostFeatures: ["sources.github"],
		});
		expect(committed.status, bodyText(committed)).toBe(200);
		const ack = await socketRequest(daemon, `/api/org/convert/${jobId}/ack`, "POST", {
			keyIds: [],
			sessionStored: true,
		});
		expect(ack.status, bodyText(ack)).toBe(200);
		const cutover = await socketRequest(daemon, `/api/org/convert/${jobId}/cutover`, "POST", {});
		expect(cutover.status, bodyText(cutover)).toBe(200);
		expect(record(cutover.body)).toMatchObject({ modeApplied: true, mode: "team" });
		expect(await mode(daemon)).toBe("team");
		const status = await waitConverted(daemon);
		expect(status).toMatchObject({ modeApplied: true, mode: "team", phase: "complete" });
		const alice = await login(daemon, "alice");
		const features = record(success(await request(daemon.origin, "/api/org/remote-features", alice), "features"));
		expect(JSON.stringify(features.features)).toContain('{"name":"sources.github","allowed":true}');
		expect((await request(daemon.origin, "/api/memories?limit=1")).status).toBe(401);

		const reverted = await socketRequest(daemon, `/api/org/convert/${jobId}/revert`, "POST", {});
		expect(reverted.status, bodyText(reverted)).toBe(200);
		expect(record(reverted.body)).toMatchObject({ phase: "reverted", modeApplied: true, mode: "local" });
		expect(await mode(daemon)).toBe("local");
		const local = await request(daemon.origin, "/api/memories?limit=100");
		expect(local.status).toBe(200);
		expect(bodyText(local)).toContain(memoryMarker);
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).toContain("mode: local");
		expect(record((await request(daemon.origin, "/health")).body).pid).toBe(pid);
		expect(record(record((await request(daemon.origin, "/health")).body).organizationMode)).toMatchObject({
			requiresTeam: false,
			blocked: false,
		});
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);
