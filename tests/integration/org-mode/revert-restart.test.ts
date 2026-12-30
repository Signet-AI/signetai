import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { storedTranscript } from "../../../platform/daemon/test-support/transcript-evidence";
import { isTailnetAddress } from "../../../platform/core/src/network";
import { resolveWorkspaceLayout } from "../../../platform/core/src/workspace-layout";
import {
	cli,
	connectorKey,
	convert,
	login,
	personalDaemon,
	seedPersonalWorkspace,
	setMode,
	socketRequest,
	soulMarker,
	waitConverted,
} from "./conversion-support";
import type { OrgDaemon } from "./daemon";
import { type Credential, record, request, until } from "./http";

const PHASES = ["unlabel", "before-switch", "after-switch", "after-files"] as const;
const SIGNALS = ["SIGKILL", "SIGTERM"] as const;

function lanAddress(): string | undefined {
	return Object.values(networkInterfaces())
		.flatMap((entries) => entries ?? [])
		.find((entry) => !entry.internal && entry.family === "IPv4" && !isTailnetAddress(entry.address))?.address;
}

async function status(url: string, credential: Credential = {}): Promise<string> {
	try {
		const headers: Record<string, string> = {};
		if (credential.cookie) headers.cookie = credential.cookie;
		const response = await fetch(url, { headers, signal: AbortSignal.timeout(2_000) });
		const body = await response.text();
		if (credential.cookie && response.status === 200 && body.includes('"username":"alice"')) return "alice";
		return String(response.status);
	} catch {
		return "ECONN";
	}
}

function watch(url: string, credential: Credential = {}) {
	const seen: string[] = [];
	let running = true;
	const loop = (async () => {
		while (running) {
			const next = await status(url, credential);
			if (seen.at(-1) !== next) seen.push(next);
			await Bun.sleep(20);
		}
	})();
	return {
		seen,
		stop: async () => {
			running = false;
			await loop;
			return seen;
		},
	};
}

function inDb<T>(daemon: OrgDaemon, read: (db: Database) => T): T {
	const db = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
	try {
		return read(db);
	} finally {
		db.close();
	}
}

function query<T>(daemon: OrgDaemon, sql: string, ...args: string[]): T[] {
	return inDb(daemon, (db) => db.query(sql).all(...args) as T[]);
}

for (const phase of PHASES)
	for (const signal of SIGNALS)
		test(`${signal} during revert (${phase}) resumes on restart without exposure or lost turns`, async () => {
			const lan = lanAddress();
			expect(lan).toBeString();
			const seam = { dir: "" };
			const daemon = await personalDaemon(async (host) => {
				host.env.SIGNET_BIND = "0.0.0.0";
				seam.dir = join(host.root, "seam");
				await mkdir(seam.dir);
				host.env.SIGNET_TEST_REVERT_SEAM = seam.dir;
				host.preload = join(import.meta.dir, "revert-crash-seams.ts");
			});
			const sessionKey = "crash-session";
			const admitted: string[] = [];
			let counter = 0;
			const turn = async (credential: Credential): Promise<number> => {
				const userMessage = `R18 ${phase} ${signal} turn ${String(++counter).padStart(4, "0")}`;
				try {
					const reply = await request(daemon.origin, "/api/hooks/user-prompt-submit", credential, "POST", {
						agentId: "default",
						sessionKey,
						harness: "claude-code",
						userMessage,
					});
					if (reply.status === 200) admitted.push(userMessage);
					return reply.status;
				} catch {
					return 0;
				}
			};
			try {
				await seedPersonalWorkspace(daemon);
				const converted = await convert(daemon);
				expect(converted.code, converted.stderr).toBe(0);
				const jobId = String((await waitConverted(daemon)).jobId);
				const bearer = { bearer: await connectorKey(daemon, "claude-code") };
				const alice = await login(daemon, "alice");
				expect(await turn(bearer)).toBe(200);
				expect(await turn(bearer)).toBe(200);
				const lanWatch = watch(`http://${lan}:${daemon.port}/api/memories?limit=1`);
				const orgWatch = watch(`${daemon.origin}/api/auth/whoami`, alice);

				await writeFile(join(seam.dir, "arm"), phase);
				const revert = socketRequest(daemon, `/api/org/convert/${jobId}/revert`, "POST", {}).catch(
					(error: unknown) => ({ status: -1, body: String(error) }),
				);
				await until(async () => existsSync(join(seam.dir, "reached")), `revert reaches ${phase}`, 120_000);
				expect(await readFile(join(seam.dir, "reached"), "utf8")).toBe(phase);
				const orgBeforeCrash = orgWatch.seen.length;
				expect(
					query<{ phase: string }>(
						daemon,
						"SELECT json_extract(progress_json,'$.phase') AS phase FROM org_jobs WHERE id=?",
						jobId,
					),
				).toEqual([{ phase: "reverting" }]);
				expect((await request(daemon.origin, "/health")).status).toBe(200);
				const held: Promise<number>[] = [];
				if (phase === "unlabel") {
					const unlabel = query<{ status: string; n: number }>(
						daemon,
						"SELECT status, count(*) AS n FROM org_jobs WHERE kind='unclassify' GROUP BY status",
					);
					expect(unlabel.find((row) => row.status === "complete")?.n).toBeGreaterThanOrEqual(1);
					expect(
						unlabel.filter((row) => row.status !== "complete").reduce((sum, row) => sum + row.n, 0),
					).toBeGreaterThan(0);
					expect(await turn(bearer)).toBe(200);
				} else {
					held.push(turn(bearer));
					await Bun.sleep(300);
				}
				await rm(join(seam.dir, "arm"));
				await daemon.kill(signal);
				expect((await revert).status).not.toBe(200);
				for (const outcome of await Promise.all(held)) expect(outcome).not.toBe(200);
				const crashedOrg = orgWatch.seen.slice(orgBeforeCrash);
				if (phase === "after-switch" || phase === "after-files") expect(crashedOrg).not.toContain("alice");

				await daemon.start();
				const samples: Record<string, unknown>[] = [];
				let reverted = false;
				const turns = (async () => {
					while (!reverted) {
						await turn(bearer);
						await Bun.sleep(100);
					}
				})();
				const orgAfterRestart = orgWatch.seen.length;
				await until(
					async () => {
						const reply = await socketRequest(daemon, "/api/org/convert").catch(() => null);
						if (reply?.status !== 200) return false;
						const view = record(record(reply.body).conversion);
						const reached = await request(daemon.origin, "/api/mode").catch(() => null);
						if (!reached) return false;
						const mode = record(reached.body).mode;
						samples.push({ ...view, appliedMode: mode });
						return view.phase === "reverted" && view.mode === "local" && mode === "local";
					},
					"revert resumes and completes without operator action",
					180_000,
				).catch((error: unknown) => {
					const log = daemon.stdout
						.split("\n")
						.filter((line) => /WARN|ERROR|revert|conversion/i.test(line))
						.slice(-20)
						.join("\n");
					throw new Error(`${String(error)}; last status ${JSON.stringify(samples.at(-1))}\n${log}`);
				});
				reverted = true;
				await turns;
				expect(await turn({})).toBe(200);
				expect(await turn({})).toBe(200);
				await Bun.sleep(500);
				const lanSeen = await lanWatch.stop();
				const orgSeen = await orgWatch.stop();

				expect(lanSeen).not.toContain("200");
				expect(lanSeen.at(-1)).toBe("ECONN");
				const restartedOrg = orgSeen.slice(orgAfterRestart);
				if (phase === "after-switch" || phase === "after-files") expect(restartedOrg).not.toContain("alice");
				const firstRefusal = restartedOrg.findIndex((entry) => entry !== "alice" && entry !== "ECONN");
				if (firstRefusal >= 0) expect(restartedOrg.slice(firstRefusal)).not.toContain("alice");
				expect(orgSeen).toContain("alice");
				expect(orgSeen.at(-1)).not.toBe("alice");

				for (const sample of samples) {
					expect(["reverting", "reverted"]).toContain(String(sample.phase));
					if (sample.phase === "reverted" && sample.appliedMode === "team") expect(sample.modeApplied).toBe(false);
				}
				expect(samples.at(-1)).toMatchObject({ phase: "reverted", mode: "local", modeApplied: true });

				await until(
					async () =>
						query<{ n: number }>(
							daemon,
							"SELECT count(*) AS n FROM transcript_capture_jobs WHERE source_identity LIKE 'live-turns:%' AND status IN ('pending','deferred','processing')",
						)[0]?.n === 0,
					"admitted turns drain",
					60_000,
				);
				expect(
					query(
						daemon,
						"SELECT status, error FROM transcript_capture_jobs WHERE source_identity LIKE 'live-turns:%' AND status='failed'",
					),
				).toEqual([]);
				const content =
					inDb(daemon, (db) => storedTranscript(db, "agent_id='default' AND session_key=?", sessionKey)) ?? "";
				const positions = admitted.map((text) => content.indexOf(text));
				for (const [index, text] of admitted.entries()) {
					expect(positions[index], text).toBeGreaterThanOrEqual(0);
					expect(content.split(text).length - 1, text).toBe(1);
				}
				expect([...positions].sort((a, b) => a - b)).toEqual(positions);
				expect(content).not.toContain("turn not captured");
				expect(
					query(daemon, "SELECT count(*) AS n FROM session_transcripts WHERE speaker_user_id IS NOT NULL"),
				).toEqual([{ n: 0 }]);
				expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).toContain("mode: local");
				expect(await readFile(join(daemon.workspace, "SOUL.md"), "utf8")).toContain(soulMarker);
				expect(await readFile(join(daemon.workspace, "AGENTS.md"), "utf8")).toBe("# Personal instructions\n");
				expect(existsSync(join(daemon.workspace, "AGENTS.md.organization"))).toBe(false);
				expect((await request(daemon.origin, "/api/memories?limit=1")).status).toBe(200);
			} catch (error) {
				if (daemon.child) await daemon.kill("SIGKILL");
				throw error;
			} finally {
				await daemon.dispose();
			}
			expect(daemon.child).toBeUndefined();
		}, 600_000);

test("a claimed organization interrupted mid-revert refuses a mode edited to local", async () => {
	const seam = { dir: "" };
	const daemon = await personalDaemon(async (host) => {
		seam.dir = join(host.root, "seam");
		await mkdir(seam.dir);
		host.env.SIGNET_TEST_REVERT_SEAM = seam.dir;
		host.preload = join(import.meta.dir, "revert-crash-seams.ts");
	});
	try {
		await seedPersonalWorkspace(daemon);
		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
		const jobId = String((await waitConverted(daemon)).jobId);
		await writeFile(join(seam.dir, "arm"), "unlabel");
		const revert = socketRequest(daemon, `/api/org/convert/${jobId}/revert`, "POST", {}).catch((error: unknown) => ({
			status: -1,
			body: String(error),
		}));
		await until(async () => existsSync(join(seam.dir, "reached")), "revert reaches unlabel", 120_000);
		await daemon.kill("SIGKILL");
		expect((await revert).status).not.toBe(200);
		await rm(join(seam.dir, "reached"));

		await setMode(daemon, "local");
		await daemon.start();
		await until(async () => existsSync(join(seam.dir, "reached")), "boot resume reaches unlabel", 120_000);
		const health = record((await request(daemon.origin, "/health")).body);
		expect(record(health.organizationMode)).toMatchObject({ requiresTeam: true, blocked: true });
		for (const path of ["/api/memories?limit=1", "/api/agents", "/api/auth/whoami"]) {
			const blocked = await request(daemon.origin, path);
			expect(blocked.status, path).toBe(503);
			expect(record(blocked.body).reason).toBe("organization_requires_team_mode");
		}
		expect(
			query<{ phase: string }>(
				daemon,
				"SELECT json_extract(progress_json,'$.phase') AS phase FROM org_jobs WHERE id=?",
				jobId,
			),
		).toEqual([{ phase: "reverting" }]);

		await rm(join(seam.dir, "arm"));
		await daemon.kill("SIGKILL");
		await setMode(daemon, "team");
		await daemon.start();
		await until(
			async () => {
				const reply = await socketRequest(daemon, "/api/org/convert").catch(() => null);
				const view = reply?.status === 200 ? record(record(reply.body).conversion) : {};
				return view.phase === "reverted" && view.mode === "local";
			},
			"revert resumes after the mode is restored",
			180_000,
		);
		expect((await request(daemon.origin, "/api/memories?limit=1")).status).toBe(200);
	} catch (error) {
		if (daemon.child) await daemon.kill("SIGKILL");
		throw error;
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);

test("a failed boot resume is recorded and the host operator reruns it over the socket", async () => {
	const seam = { dir: "" };
	const daemon = await personalDaemon(async (host) => {
		seam.dir = join(host.root, "seam");
		await mkdir(seam.dir);
		host.env.SIGNET_TEST_REVERT_SEAM = seam.dir;
		host.preload = join(import.meta.dir, "revert-crash-seams.ts");
	});
	let tcpWatch: ReturnType<typeof watch> | undefined;
	try {
		await seedPersonalWorkspace(daemon);
		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
		const jobId = String((await waitConverted(daemon)).jobId);
		await writeFile(join(seam.dir, "arm"), "after-switch");
		const revert = socketRequest(daemon, `/api/org/convert/${jobId}/revert`, "POST", {}).catch((error: unknown) => ({
			status: -1,
			body: String(error),
		}));
		await until(async () => existsSync(join(seam.dir, "reached")), "revert reaches the switch", 120_000);
		await rm(join(seam.dir, "arm"));
		await daemon.kill("SIGKILL");
		expect((await revert).status).not.toBe(200);
		expect(
			query<{ claimed: number; phase: string; error: string | null }>(
				daemon,
				"SELECT (SELECT claimed_at IS NOT NULL FROM organization WHERE id=1) AS claimed, json_extract(progress_json,'$.phase') AS phase, error FROM org_jobs WHERE id=?",
				jobId,
			),
		).toEqual([{ claimed: 0, phase: "reverting", error: null }]);

		await chmod(daemon.workspace, 0o555);
		await daemon.start();
		tcpWatch = watch(`${daemon.origin}/api/memories?limit=1`);
		let failed: Record<string, unknown> = {};
		await until(
			async () => {
				const reply = await socketRequest(daemon, "/api/org/convert").catch(() => null);
				failed = reply?.status === 200 ? record(record(reply.body).conversion) : { status: reply?.status };
				return typeof failed.error === "string";
			},
			"the failed boot resume is recorded on the job",
			120_000,
		).catch((error: unknown) => {
			throw new Error(`${String(error)}; last ${JSON.stringify(failed)}`);
		});
		expect(failed).toMatchObject({ jobId, phase: "reverting", status: "running" });
		expect(String(failed.error)).toStartWith("revert_incomplete:");
		const shown = await cli(daemon, ["org", "convert", "--status"]);
		expect(shown.code, shown.stderr).toBe(0);
		expect(shown.stdout).toContain(`Conversion ${jobId}: reverting (revert_incomplete:`);

		for (const [path, method] of [
			["/api/org/convert", "GET"],
			[`/api/org/convert/${jobId}`, "GET"],
			[`/api/org/convert/${jobId}/revert`, "POST"],
			["/api/memories?limit=1", "GET"],
		] as const)
			expect((await request(daemon.origin, path, {}, method, method === "POST" ? {} : undefined)).status, path).toBe(
				401,
			);
		for (const path of ["/api/memories?limit=1", "/api/org/users", "/api/agents"])
			expect((await socketRequest(daemon, path)).status, path).toBe(401);
		expect((await socketRequest(daemon, `/api/org/convert/${jobId}/cutover`, "POST", {})).status).toBe(401);
		expect(existsSync(join(resolveWorkspaceLayout(daemon.workspace).runtime, "setup-token"))).toBe(false);
		expect(
			query<{ minted: number }>(daemon, "SELECT setup_token_hash IS NOT NULL AS minted FROM organization WHERE id=1"),
		).toEqual([{ minted: 0 }]);
		const anyToken = "a".repeat(43);
		for (const [path, body] of [
			[
				"/api/org/claim",
				{
					setupToken: anyToken,
					organizationName: "Evil",
					admin: { username: "mallory", displayName: "Mallory", password: "mallory password long 1234" },
				},
			],
			["/api/org/bootstrap", { setupToken: anyToken, publicUrl: "https://pub.example.test" }],
		] as const) {
			const refused = await request(daemon.origin, path, {}, "POST", body);
			expect(refused.status, path).toBe(401);
			expect(record(refused.body).reason, path).toBe("invalid_credential");
		}

		const stillBroken = await cli(daemon, ["org", "convert", "--revert"]);
		expect(stillBroken.code).not.toBe(0);
		expect(`${stillBroken.stdout}${stillBroken.stderr}`).toContain("revert");
		expect(
			query<{ phase: string }>(
				daemon,
				"SELECT json_extract(progress_json,'$.phase') AS phase FROM org_jobs WHERE id=?",
				jobId,
			),
		).toEqual([{ phase: "reverting" }]);

		await chmod(daemon.workspace, 0o755);
		const before = await tcpWatch.stop();
		tcpWatch = undefined;
		expect(before).not.toContain("200");
		const rerun = await cli(daemon, ["org", "convert", "--revert"]);
		expect(rerun.code, `${rerun.stdout}${rerun.stderr}`).toBe(0);
		const finished = record(record((await socketRequest(daemon, "/api/org/convert")).body).conversion);
		expect(finished).toMatchObject({ phase: "reverted", mode: "local", modeApplied: true, error: null });
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).toContain("mode: local");
		expect(await readFile(join(daemon.workspace, "SOUL.md"), "utf8")).toContain(soulMarker);
		expect(await readFile(join(daemon.workspace, "AGENTS.md"), "utf8")).toBe("# Personal instructions\n");
		expect((await request(daemon.origin, "/api/memories?limit=1")).status).toBe(200);
		expect(
			query<{ claimed: number; users: number }>(
				daemon,
				"SELECT (SELECT claimed_at IS NOT NULL FROM organization WHERE id=1) AS claimed, (SELECT count(*) FROM users) AS users",
			),
		).toEqual([{ claimed: 0, users: 1 }]);
	} catch (error) {
		if (daemon.child) await daemon.kill("SIGKILL");
		throw error;
	} finally {
		await tcpWatch?.stop();
		await chmod(daemon.workspace, 0o755).catch(() => undefined);
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);
