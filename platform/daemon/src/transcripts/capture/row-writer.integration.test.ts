import { afterEach, beforeEach, expect, test } from "bun:test";
import { mergeTranscriptContent } from "../store/turn-merge";
import { snapshotTurns } from "../store/turn-row-merge";
import { canonicalSessionText, type TranscriptTurn } from "../store/jsonl";
import { type Cut, isBatch, isPublish, type Job, rowOwner } from "./__tests__/row-owner";

const session = { agentId: "agent-a", sessionKey: "key" };
const big = "metric ".repeat(300_000).trimEnd();
const pair: TranscriptTurn[] = [
	{ role: "assistant", content: "hello" },
	{ role: "user", content: "next" },
];
const large: TranscriptTurn[] = [
	{ role: "assistant", content: big },
	{ role: "user", content: "after the report" },
];

let rows: Awaited<ReturnType<typeof rowOwner>>;
beforeEach(async () => {
	rows = await rowOwner();
});
afterEach(async () => {
	await rows.close();
});

async function seed(text: string, target = session): Promise<void> {
	const job = await rows.addJob(target, "snapshot");
	expect(await rows.snapshot(job, text)).toBe("stored");
}

function release(job: Job): Promise<unknown> {
	return rows.reclaim(job);
}

const work = {
	"a pair of turns": {
		kind: "live",
		text: canonicalSessionText(pair),
		commit: (job: Job) => rows.live(job, pair),
		targets: { commit: (request) => request.kind === "transcript_capture_transition" },
	},
	"a two megabyte turn": {
		kind: "live",
		text: canonicalSessionText(large),
		commit: (job: Job) => rows.live(job, large),
		targets: { commit: isPublish, staging: (request) => isBatch(request, 1) },
	},
	"an end snapshot": {
		kind: "snapshot",
		text: canonicalSessionText(large),
		commit: (job: Job, before: string) =>
			rows.snapshot(job, [before, canonicalSessionText(large)].filter(Boolean).join("\n")),
		targets: { commit: isPublish, staging: (request) => isBatch(request, 1) },
	},
} satisfies Record<
	string,
	{
		kind: Job["kind"];
		text: string;
		commit: (job: Job, before: string) => Promise<string>;
		targets: Record<string, typeof isPublish>;
	}
>;

for (const [name, { kind, text, commit, targets }] of Object.entries(work))
	for (const [point, target] of Object.entries(targets))
		for (const cut of ["before", "during", "after"] satisfies Cut[])
			for (const before of ["", "User: earlier"])
				test(`${name} for ${before ? "a stored" : "a new"} session survives an owner kill ${cut} its ${point}`, async () => {
					if (before) await seed(before);
					const job = await rows.addJob(session, kind);
					let reached = false;
					rows.intercept(async (request) => {
						if (reached || !target(request)) return;
						reached = true;
						if (cut === "before") {
							rows.killOwner();
							throw new Error("owner killed before its commit");
						}
						const paused = await rows.restart(cut);
						void paused.kill();
					});
					await expect(commit(job, before)).rejects.toThrow();
					expect(reached).toBe(true);
					rows.intercept(undefined);
					await rows.restart();
					await rows.recover();
					const committed = cut === "after" && point === "commit";
					const complete = [before, text].filter(Boolean).join("\n");
					expect(await rows.text(session)).toBe(committed ? complete : before || undefined);
					expect(await rows.jobStatus(job)).toBe(!committed ? "failed" : kind === "live" ? undefined : "completed");
					if (!committed) {
						await release(job);
						expect(await commit(job, before)).toBe("stored");
					}
					if (kind === "live") expect(await commit(job, before)).toBe("stored");
					else await expect(commit(job, before)).rejects.toThrow("lease was lost");
					expect(await rows.text(session)).toBe(complete);
					expect(await rows.jobStatus(job)).toBe(kind === "live" ? undefined : "completed");
					await rows.clean();
					expect(await rows.text(session)).toBe(complete);
					expect(
						await rows.all(
							"SELECT turn_storage,turn_staging,turn_canceled,turn_count=(SELECT count(*) FROM session_transcript_turns WHERE part=0) AS counted FROM session_transcripts",
						),
					).toEqual([{ turn_storage: 1, turn_staging: null, turn_canceled: 0, counted: 1 }]);
				}, 60_000);

for (const [size, turns] of [
	["inline", pair],
	["staged", large],
] as const)
	for (const storage of ["rows", "text"])
		test(`a spent ${size} commit answers only the request it stored (${storage})`, async () => {
			if (storage === "text")
				await rows.run(
					"INSERT INTO session_transcripts(agent_id,session_key,harness,created_at,updated_at,content) VALUES (?,?,'test','2020-01-01','2020-01-01','User: earlier')",
					session.agentId,
					session.sessionKey,
				);
			const job = await rows.addJob(session, "live");
			expect(await rows.live(job, turns)).toBe("stored");
			const stored = await rows.text(session);
			await rows.restart();
			expect(await rows.live(job, turns)).toBe("stored");
			const changed = [...turns.slice(0, -1), { role: "assistant" as const, content: "another reply" }];
			const conflict = { code: "REQUEST_ID_CONFLICT" };
			await expect(rows.live(job, changed)).rejects.toMatchObject(conflict);
			await expect(rows.live(job, turns, { answered: true })).rejects.toMatchObject(conflict);
			await expect(rows.live(job, turns, { userId: "another" })).rejects.toMatchObject(conflict);
			expect(await rows.text(session)).toBe(stored);
			expect(await rows.live(await rows.addJob(session, "live"), changed)).toBe("stored");
			expect(await rows.text(session)).toContain("another reply");
		});

test("a stage of a session that never published leaves no trace once its job is gone", async () => {
	const job = await rows.addJob(session, "live");
	rows.intercept(async (request) => {
		if (isPublish(request)) throw new Error("stopped before publishing");
	});
	await expect(rows.live(job, large)).rejects.toThrow("stopped before publishing");
	rows.intercept(undefined);
	expect(await rows.head(session)).toBeUndefined();
	await rows.clean();
	expect((await rows.all("SELECT 1 FROM session_transcript_turns")).length).toBeGreaterThan(0);
	await rows.run("DELETE FROM transcript_capture_jobs WHERE id=?", job.grant.lease.jobId);
	await rows.clean();
	expect(await rows.all("SELECT 1 FROM session_transcripts UNION ALL SELECT 1 FROM session_transcript_turns")).toEqual(
		[],
	);
});

test.each(["batch", "publish"])(
	"maintenance before the %s of a first stage leaves the stage of a live job whole",
	async (step) => {
		const job = await rows.addJob(session, "live");
		let cleaned = 0;
		rows.intercept(async (request) => {
			if (step === "batch" ? !isBatch(request, 1) : !isPublish(request)) return;
			cleaned++;
			await rows.clean();
		});
		expect(await rows.live(job, large)).toBe("stored");
		expect(cleaned).toBe(1);
		expect(await rows.text(session)).toBe(canonicalSessionText(large));
	},
);

test("maintenance removes the hidden first stage of a job whose lease has ended", async () => {
	const job = await rows.addJob(session, "live");
	rows.intercept(async (request) => {
		if (isPublish(request)) throw new Error("stopped before publishing");
	});
	await expect(rows.live(job, large)).rejects.toThrow("stopped before publishing");
	rows.intercept(undefined);
	expect(await rows.all("SELECT turn_storage,turn_revision FROM session_transcripts")).toEqual([
		{ turn_storage: 2, turn_revision: 0 },
	]);
	await rows.recover();
	await rows.clean();
	expect(await rows.all("SELECT 1 FROM session_transcripts UNION ALL SELECT 1 FROM session_transcript_turns")).toEqual(
		[],
	);
	await release(job);
	expect(await rows.live(job, large)).toBe("stored");
	expect(await rows.text(session)).toBe(canonicalSessionText(large));
});

test("a small live turn takes over a first stage that was abandoned half cleaned", async () => {
	const job = await rows.addJob(session, "live");
	rows.intercept(async (request) => {
		if (isPublish(request)) throw new Error("stopped before publishing");
	});
	await expect(rows.live(job, large)).rejects.toThrow("stopped before publishing");
	rows.intercept(undefined);
	await rows.run("UPDATE session_transcripts SET turn_staging=NULL");
	expect(await rows.live(await rows.addJob(session, "live"), pair)).toBe("stored");
	expect(await rows.text(session)).toBe(canonicalSessionText(pair));
	await rows.clean();
	expect(await rows.text(session)).toBe(canonicalSessionText(pair));
});

for (const kind of ["live", "snapshot"] as const)
	for (const before of ["", "User: old secret"])
		test(`a purge and a new session with the same key stop an open ${kind} stage of ${before ? "a stored" : "a new"} session`, async () => {
			if (before) await seed(before);
			const job = await rows.addJob(session, kind);
			let purged = false;
			rows.intercept(async (request) => {
				if (purged || !isPublish(request)) return;
				purged = true;
				rows.intercept(undefined);
				await rows.purge(session);
				await rows.lifecycle(session, "end");
				await rows.lifecycle(session, "start");
				await Bun.sleep(2);
				expect(await rows.live(await rows.addJob(session, "live", new Date().toISOString()), pair)).toBe("stored");
			});
			const late = kind === "live" ? rows.live(job, large) : rows.snapshot(job, `${before}\nUser: ${big}`);
			await expect(late).rejects.toThrow("lease was lost");
			expect(purged).toBe(true);
			await rows.clean();
			expect(await rows.text(session)).toBe(canonicalSessionText(pair));
			expect(await rows.all("SELECT count(*) AS n FROM session_transcript_turns")).toEqual([{ n: 2 }]);
		}, 60_000);

test("a stage does not publish into a later generation of its session", async () => {
	await seed("User: earlier");
	await rows.run(
		"INSERT INTO session_transcript_deletions(agent_id,session_key,generation,watermark,phase,blocked,ended,opened_at) VALUES ('agent-a','key',1,'2020-01-01T00:00:00.000Z','complete',0,0,'2020-01-01T00:00:00.000Z')",
	);
	const job = await rows.addJob(session, "snapshot");
	rows.intercept(async (request) => {
		if (!isPublish(request)) return;
		rows.intercept(undefined);
		await rows.run("UPDATE session_transcript_deletions SET generation=2");
	});
	expect(await rows.snapshot(job, "User: earlier\nUser: stale")).toBe("deleted");
	expect(await rows.text(session)).toBe("User: earlier");
	expect(await rows.jobStatus(job)).toBe("processing");
});

for (const [lost, sql] of [
	["released", "UPDATE transcript_capture_jobs SET status='pending'"],
	["leased again", "UPDATE transcript_capture_jobs SET lifecycle_token='other'"],
] as const)
	test(`a stage does not publish after its job was ${lost}`, async () => {
		await seed("User: earlier");
		const job = await rows.addJob(session, "snapshot");
		rows.intercept(async (request) => {
			if (!isPublish(request)) return;
			rows.intercept(undefined);
			await rows.run(`${sql} WHERE id=?`, job.grant.lease.jobId);
		});
		await expect(rows.snapshot(job, "User: earlier\nUser: late")).rejects.toThrow("lease was lost");
		expect(await rows.text(session)).toBe("User: earlier");
	});

test("a snapshot gives up after three changed attempts and keeps its job", async () => {
	await seed("User: earlier");
	const job = await rows.addJob(session, "snapshot");
	let attempts = 0;
	rows.intercept(async (request) => {
		if (!isPublish(request)) return;
		attempts++;
		const interrupt = rows.live(await rows.addJob(session, "live"), [{ role: "user", content: `live ${attempts}` }]);
		expect(await interrupt).toBe("stored");
	});
	expect(await rows.snapshot(job, "User: earlier\nAssistant: from the file")).toBe("changed");
	rows.intercept(undefined);
	expect(attempts).toBe(3);
	expect(await rows.jobStatus(job)).toBe("processing");
	expect(await rows.text(session)).toBe("User: earlier\nUser: live 1\nUser: live 2\nUser: live 3");
	expect(await rows.snapshot(job, "User: earlier\nAssistant: from the file")).toBe("stored");
	expect(await rows.text(session)).toBe(
		mergeTranscriptContent(
			"User: earlier\nUser: live 1\nUser: live 2\nUser: live 3",
			"User: earlier\nAssistant: from the file",
		),
	);
});

test("an unchanged snapshot writes no rows and still completes its job", async () => {
	const text = "User: one\nAssistant: two";
	await seed(text);
	const [stored] = await rows.all<Record<string, unknown>>("SELECT * FROM session_transcripts");
	const ids = await rows.all("SELECT id FROM session_transcript_turns");
	for (const mode of ["merge", "replace", "keep"] as const) {
		const job = await rows.addJob(session, "snapshot");
		expect(await rows.snapshot(job, text, mode)).toBe("stored");
		expect(await rows.jobStatus(job)).toBe("completed");
	}
	expect(await rows.all("SELECT * FROM session_transcripts")).toEqual([stored]);
	expect(await rows.all("SELECT id FROM session_transcript_turns")).toEqual(ids);
	await rows.live(await rows.addJob(session, "live"), [{ role: "user", content: "three" }]);
	expect((await rows.head(session))?.completedAt).toBeNull();
	const job = await rows.addJob(session, "snapshot");
	expect(await rows.snapshot(job, "User: replaced", "replace", "2030-01-01T00:00:00.000Z")).toBe("stored");
	expect(await rows.text(session)).toBe("User: replaced");
	expect((await rows.head(session))?.completedAt).toBe("2030-01-01T00:00:00.000Z");
});

test("a conversation over the size limit is refused and nothing is stored or cut", async () => {
	const job = await rows.addJob(session, "live");
	await rows.live(job, pair);
	await rows.run("UPDATE session_transcripts SET content_bytes=? WHERE session_key='key'", 256 * 1024 * 1024);
	for (const turns of [pair, large])
		await expect(rows.live(await rows.addJob(session, "live"), turns)).rejects.toMatchObject({ code: "too_large" });
	expect(await rows.all("SELECT count(*) AS n FROM transcript_capture_jobs WHERE status='processing'")).toEqual([
		{ n: 2 },
	]);
	expect(await rows.all("SELECT turn_count AS n FROM session_transcripts")).toEqual([{ n: 2 }]);
});

test("two agents, a classified session and a relabel while staging keep text in its own scope", async () => {
	const other = { ...session, agentId: "agent-b" };
	const compartment = 42;
	await rows.run("INSERT INTO classifications(id,name) VALUES('cls_hr','HR')");
	await rows.run("INSERT INTO compartments(id,key) VALUES(?,'cls_hr')", compartment);
	await rows.run("INSERT INTO compartment_members VALUES(?,'cls_hr')", compartment);
	const label = (agentId: string) =>
		rows.run(
			"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('session','key',?,'cls_hr')",
			agentId,
		);
	const compartments = () =>
		rows.all<{ agent_id: string; labels: string | null }>(
			"SELECT t.agent_id,(SELECT group_concat(m.classification_id) FROM compartment_members m WHERE m.compartment_id=t.compartment_id) AS labels FROM session_transcripts t ORDER BY t.agent_id",
		);
	await label("agent-b");
	await Promise.all([
		rows.live(await rows.addJob(session, "live"), [{ role: "user", content: "public" }, ...large]),
		rows.live(await rows.addJob(other, "live", undefined, compartment), [
			{ role: "user", content: "secret" },
			...large,
		]),
	]);
	const rest = canonicalSessionText(large);
	expect(await rows.text(session)).toBe(`User: public\n${rest}`);
	expect(await rows.text(other)).toBe(`User: secret\n${rest}`);
	expect(await compartments()).toEqual([
		{ agent_id: "agent-a", labels: null },
		{ agent_id: "agent-b", labels: "cls_hr" },
	]);
	let publishes = 0;
	rows.intercept(async (request) => {
		if (!isPublish(request) || ++publishes > 1) return;
		await label("agent-a");
		await rows.run("UPDATE session_transcripts SET compartment_id=? WHERE agent_id='agent-a'", compartment);
		await rows.run(
			"UPDATE transcript_capture_jobs SET compartment_id=?,status='pending',lease_token=NULL,lease_expires_at=NULL WHERE agent_id='agent-a'",
			compartment,
		);
	});
	const text = `User: public\n${rest}\nUser: now classified`;
	await expect(rows.snapshot(await rows.addJob(session, "snapshot"), text)).rejects.toThrow("lease was lost");
	expect(publishes).toBe(1);
	expect(await rows.text(session)).toBe(`User: public\n${rest}`);
	expect(await rows.snapshot(await rows.addJob(session, "snapshot", undefined, compartment), text)).toBe("stored");
	expect(publishes).toBe(2);
	expect(await rows.text(session)).toBe(`User: public\n${rest}\nUser: now classified`);
	expect(await rows.text(other)).toBe(`User: secret\n${rest}`);
	expect(await compartments()).toEqual([
		{ agent_id: "agent-a", labels: "cls_hr" },
		{ agent_id: "agent-b", labels: "cls_hr" },
	]);
}, 60_000);

test("a session with stored text keeps its text form", async () => {
	await rows.run(
		"INSERT INTO session_transcripts(agent_id,session_key,harness,created_at,updated_at,content) VALUES ('agent-a','key','test','2020-01-01','2020-01-01','User: old form')",
	);
	expect(await rows.live(await rows.addJob(session, "live"), pair)).toBe("stored");
	const [stored] = await rows.all("SELECT turn_storage,content FROM session_transcripts");
	expect(stored).toEqual({ turn_storage: 0, content: `User: old form\n${canonicalSessionText(pair)}` });
	expect(await rows.snapshot(await rows.addJob(session, "snapshot"), "User: other")).toBe("changed");
	expect(await rows.all("SELECT turn_storage,content FROM session_transcripts")).toEqual([stored]);
});

test("an empty head left by a speaker binding becomes a row session", async () => {
	await rows.run(
		"INSERT INTO session_transcripts(agent_id,session_key,harness,created_at,content,speaker_user_id) VALUES ('agent-a','key','test','2020-01-01','','user-a')",
	);
	await rows.live(await rows.addJob(session, "live"), pair, { userId: "user-a" });
	expect(await rows.all("SELECT turn_storage,speaker_user_id,created_at FROM session_transcripts")).toEqual([
		{ turn_storage: 1, speaker_user_id: "user-a", created_at: "2020-01-01" },
	]);
});

const reply: TranscriptTurn[] = [
	{ role: "assistant", content: "late reply" },
	{ role: "user", content: "late prompt" },
];

for (const contained of [false, true])
	for (const landing of ["before the job", "between plan and publish", "between two attempts"] as const)
		test(`an upload keeps a later live turn that lands ${landing}${contained ? " and is in its text" : ""}`, async () => {
			await rows.live(await rows.addJob(session, "live"), [{ role: "user", content: "start" }]);
			const upload = await rows.addJob(session, "snapshot");
			const text = contained
				? `User: start, corrected\n${canonicalSessionText(reply)}\nAssistant: after it`
				: "User: start, corrected\nAssistant: final reply";
			const land = async () => expect(await rows.live(await rows.addJob(session, "live"), reply)).toBe("stored");
			if (landing === "before the job") await land();
			else if (landing === "between plan and publish")
				rows.intercept(async (request) => {
					if (!isPublish(request)) return;
					rows.intercept(undefined);
					await land();
				});
			else {
				expect(await rows.snapshot(upload, text, "replace", undefined, false)).toBe("stored");
				expect(await rows.text(session)).toBe(text);
				await land();
			}
			const expected = contained ? text : `${text}\n${canonicalSessionText(reply)}`;
			for (const completes of [false, true]) {
				expect(await rows.snapshot(upload, text, "replace", undefined, completes)).toBe("stored");
				expect(await rows.text(session)).toBe(expected);
			}
			expect(await rows.jobStatus(upload)).toBe("completed");
			expect(await rows.snapshot(await rows.addJob(session, "snapshot"), "User: compacted", "replace")).toBe("stored");
			expect(await rows.text(session)).toBe("User: compacted");
		});

test("an upload that drops a turn keeps the same words said again later", async () => {
	const yes: TranscriptTurn[] = [{ role: "user", content: "yes" }];
	await rows.live(await rows.addJob(session, "live"), [{ role: "assistant", content: "ok" }, ...yes]);
	const upload = await rows.addJob(session, "snapshot");
	await rows.live(await rows.addJob(session, "live"), yes);
	for (const completes of [false, true]) {
		expect(await rows.snapshot(upload, "Assistant: ok", "replace", undefined, completes)).toBe("stored");
		expect(await rows.text(session)).toBe("Assistant: ok\nUser: yes");
	}
	const covered = await rows.addJob(session, "snapshot");
	await rows.live(await rows.addJob(session, "live"), yes);
	expect(await rows.snapshot(covered, "Assistant: ok\nUser: yes", "replace")).toBe("stored");
	expect(await rows.text(session)).toBe("Assistant: ok\nUser: yes\nUser: yes");
});

for (const [name, ending] of [
	["CRLF line ends", "\r\n"],
	["CRLF and blank lines", "\r\n\r\n"],
	["blank lines", "\n\n\n"],
	["spaces and blank lines", "  \r\n \n"],
] as const)
	for (const flat of [false, true])
		test(`a converted session with ${name} gets no second copy of a turn from ${flat ? "one-line" : "full"} client turns`, async () => {
			const lines = flat ? "first line second line" : "first line\nsecond line";
			const turns: TranscriptTurn[] = [
				{ role: "user", content: "question" },
				{ role: "assistant", content: lines },
			];
			const old = `User: question${ending}\nAssistant: first line\r\nsecond line${ending}`;
			await rows.run(
				"INSERT INTO session_transcripts(agent_id,session_key,harness,created_at,updated_at,content) VALUES ('agent-a','key','test','2020-01-01','2020-01-01',CAST(? AS TEXT))",
				old,
			);
			await rows.convert();
			expect(await rows.text(session)).toBe(old);
			const stored = async () =>
				snapshotTurns((await rows.text(session)) ?? "").map(({ role, content }) => [
					role,
					content.replace(/\s+/g, " ").trim(),
				]);
			const known = () => turns.map(({ role, content }) => [role, content.replace(/\s+/g, " ")]);
			const send = async (turn: TranscriptTurn, exact: boolean) =>
				expect(await rows.live(await rows.addJob(session, "live"), [turn], { exact })).toBe("stored");
			await send({ role: "assistant", content: "first line\nsecond line" }, false);
			expect(await stored()).toEqual(known());
			turns.push({ role: "user", content: "next" });
			await send({ role: "user", content: "next" }, true);
			expect(await rows.text(session)).toBe(`${old}\nUser: next`);
			for (const extra of [[], [], [{ role: "assistant", content: "answer" } as const]]) {
				turns.push(...extra);
				const file = canonicalSessionText(turns);
				expect(await rows.snapshot(await rows.addJob(session, "snapshot"), file)).toBe("stored");
				expect(await stored()).toEqual(known());
			}
			const file = canonicalSessionText(turns);
			expect(await rows.snapshot(await rows.addJob(session, "snapshot"), file, "replace")).toBe("stored");
			expect(await rows.text(session)).toBe(file);
		});

test("random uploads keep every later live turn once, behind their own turns", async () => {
	let state = Number(process.env.SIGNET_TURN_TEST_SEED) || 0x51ab3;
	const rand = (n: number) => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) % n;
	};
	for (let sequence = 0; sequence < 40; sequence++) {
		const target = { agentId: "agent-a", sessionKey: `upload-${sequence}` };
		const earlier: TranscriptTurn[] = [];
		const later: TranscriptTurn[] = [];
		const land = async (known: TranscriptTurn[], words: string) => {
			const turns: TranscriptTurn[] = [
				{ role: "assistant", content: words },
				{ role: "user", content: rand(9) ? `${words}?` : `${words} ${big.slice(0, 1_200_000)}` },
			];
			expect(await rows.live(await rows.addJob(target, "live"), turns)).toBe("stored");
			known.push(...turns);
		};
		for (let i = rand(4); i > 0; i--) await land(earlier, ["yes", "ok", "again"][rand(3)] ?? "yes");
		const upload = await rows.addJob(target, "snapshot");
		for (let i = rand(3); i > 0; i--) await land(later, `later ${i}`);
		const own = [
			...earlier.filter(() => rand(4) > 0),
			...later.filter(() => rand(3) === 0),
			{ role: "assistant", content: "last" } as const,
		];
		let races = rand(3);
		rows.intercept(async (request) => {
			if (!isPublish(request) || races-- <= 0) return;
			const hook = rows.pause();
			await land(later, `race ${races}`);
			rows.intercept(hook);
		});
		const text = canonicalSessionText(own);
		expect(await rows.snapshot(upload, text, "replace", undefined, false)).toBe("stored");
		rows.intercept(undefined);
		if (rand(2)) await land(later, "between");
		expect(await rows.snapshot(upload, text, "replace")).toBe("stored");
		const kept = later.filter((turn) => !own.some((other) => other.content === turn.content));
		expect(await rows.text(target)).toBe(canonicalSessionText([...own, ...kept]));
	}
}, 120_000);

test("a session bound to a speaker reads as empty until its first snapshot is stored", async () => {
	await rows.run(
		"INSERT INTO session_transcripts(agent_id,session_key,harness,created_at,content,speaker_user_id) VALUES ('agent-a','key','test','2020-01-01','','user-a')",
	);
	const seen: unknown[] = [];
	const read = async () => seen.push(await rows.detail(session));
	await read();
	const job = await rows.addJob(session, "snapshot");
	rows.intercept(async (request) => {
		if (request.kind !== "transcript_turn_stage") return;
		const hook = rows.pause();
		await read();
		rows.intercept(hook);
	});
	expect(await rows.snapshot(job, canonicalSessionText(large), "replace")).toBe("stored");
	rows.intercept(undefined);
	expect(seen.length).toBeGreaterThan(4);
	expect(new Set(seen)).toEqual(new Set([""]));
	expect(await rows.detail(session)).toBe(canonicalSessionText(large));
});

test("random live turns, late prompts and snapshots equal the string merge", async () => {
	let state = Number(process.env.SIGNET_TURN_TEST_SEED) || 0x2f6e2b1;
	const rand = (n: number) => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) % n;
	};
	const bodies = ["yes", "ok", "a b", "first\nsecond", "line User: label", "é 😀", "again", "x\n\ny"];
	const pick = () => bodies[rand(bodies.length)] ?? "yes";
	const turn = (role: "user" | "assistant"): TranscriptTurn => ({ role, content: pick() });
	const sequences = Number(process.env.SIGNET_TURN_SEQUENCES) || 60;
	let filledInPlace = 0;
	let invalidatedPlans = 0;
	for (let sequence = 0; sequence < sequences; sequence++) {
		const target = { agentId: "agent-a", sessionKey: `random-${sequence}` };
		const canonical: (TranscriptTurn | { late: TranscriptTurn })[] = [];
		const history: string[] = [];
		let text = "";
		const append = async (turns: TranscriptTurn[]) => {
			expect(await rows.live(await rows.addJob(target, "live"), turns)).toBe("stored");
			canonical.push(...turns);
			text = [text, canonicalSessionText(turns)].filter(Boolean).join("\n");
		};
		const known = () => canonical.flatMap((entry) => ("late" in entry ? [] : [entry]));
		const fill = async () => {
			const index = canonical.findIndex((entry) => "late" in entry);
			const entry = canonical[index];
			if (!entry || !("late" in entry)) return;
			const from = known();
			canonical[index] = entry.late;
			const to = known();
			const job = await rows.addJob(target, "live");
			expect(await rows.live(job, [entry.late], { rebuild: { from, to } })).toBe("stored");
			const inPlace = text === canonicalSessionText(from);
			filledInPlace += Number(inPlace && index < canonical.length - 1);
			text = inPlace ? canonicalSessionText(to) : [text, canonicalSessionText([entry.late])].filter(Boolean).join("\n");
		};
		const steps = 3 + rand(5);
		for (let step = 0; step < steps; step++) {
			const action = rand(6);
			if (action < 2) await append([turn("assistant"), turn("user")]);
			else if (action === 2) await append([turn("user")]);
			else if (action === 3) {
				canonical.push({ late: turn("user") });
				await append([turn("assistant"), turn("user")]);
			} else if (action === 4) await fill();
			else {
				const own = known();
				const cut = own.length ? rand(own.length + 1) : 0;
				const incoming = canonicalSessionText([
					...own.slice(rand(2) ? 0 : rand(cut + 1), cut),
					...Array.from({ length: 1 + rand(2) }, () => turn(rand(2) ? "user" : "assistant")),
					...(rand(2) ? own.slice(cut) : []),
				]);
				const wanted = rand(3);
				let landed = 0;
				let publishes = 0;
				rows.intercept(async (request) => {
					if (!isPublish(request)) return;
					publishes++;
					if (landed === wanted) return;
					landed++;
					const hook = rows.pause();
					await append([turn("assistant"), turn("user")]);
					rows.intercept(hook);
				});
				const job = await rows.addJob(target, "snapshot");
				expect(await rows.snapshot(job, incoming)).toBe("stored");
				rows.intercept(undefined);
				expect(publishes).toBe(wanted + 1);
				invalidatedPlans += publishes - 1;
				text = mergeTranscriptContent(text, incoming);
			}
			history.push(text);
			const stored = (await rows.text(target)) ?? "";
			if (JSON.stringify(snapshotTurns(stored)) !== JSON.stringify(snapshotTurns(text)))
				throw new Error(`Sequence ${sequence} differs: ${JSON.stringify({ history, stored })}`);
		}
	}
	expect(filledInPlace).toBeGreaterThan(0);
	expect(invalidatedPlans).toBeGreaterThan(0);
}, 600_000);
