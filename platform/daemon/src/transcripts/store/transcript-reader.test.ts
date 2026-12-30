import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { fixture, now, scope } from "./__tests__/turn-rows";
import {
	executeTranscriptRead,
	readPinnedTranscriptPage,
	readTranscriptMetadata,
	readTranscriptPages,
	retryTranscriptRead,
	seekPinnedTranscriptByte,
	transcriptPageReader,
	transcriptPagesHash,
	transcriptPagesText,
	TranscriptReadChanged,
} from "./transcript-reader";
import { appendTranscriptTurn } from "./turn-rows";

test("reads mixed formats in bounded pages, with matching bytes and SHA-256", async () => {
	const { handle, db, owner, merge } = fixture();
	try {
		const text = `User: ${"é🙂".repeat(170_000)}\nAssistant: ${"response\n".repeat(30_000)}end`;
		merge(text);
		db.prepare("UPDATE session_transcripts SET turn_storage=0,content=? WHERE agent_id=? AND session_key=?").run(
			text,
			"bob",
			scope.sessionKey,
		);
		const original = Buffer.from(text);
		for (const agent of [scope.agentId, "bob"]) {
			const metadata = readTranscriptMetadata(owner, agent, scope.sessionKey);
			if (!metadata) throw new Error("Expected transcript");
			const read = transcriptPageReader(async (request) => executeTranscriptRead(owner, request), metadata.pin);
			expect(metadata.pin.bytes).toBe(original.byteLength);
			expect(await transcriptPagesHash(readTranscriptPages(read, "forward", metadata.pin.bytes))).toBe(
				createHash("sha256").update(original).digest("hex"),
			);
			const tail: Uint8Array[] = [];
			for await (const part of readTranscriptPages(read, "backward", 300_001)) tail.unshift(part);
			expect(Buffer.concat(tail).equals(original.subarray(-300_001))).toBe(true);
			const offset = 111_112;
			const range = seekPinnedTranscriptByte(owner, metadata.pin, offset);
			if (range.kind !== "found") throw new Error("Expected byte position");
			expect(
				Buffer.from((await read("forward", 701, range.cursor)).bytes).equals(original.subarray(offset, offset + 701)),
			).toBe(true);
		}
	} finally {
		handle.close();
	}
});

test("does not follow an alias past a tombstoned exact head", () => {
	const { handle, db, owner } = fixture();
	try {
		db.prepare("INSERT INTO session_transcripts(agent_id,session_key,content,created_at) VALUES(?,?,?,?)").run(
			scope.agentId,
			"alias",
			"User: alias",
			now,
		);
		expect(readTranscriptMetadata(owner, scope.agentId, "absent", "alias")?.pin.scope.sessionKey).toBe("alias");
		expect(readTranscriptMetadata(owner, scope.agentId, scope.sessionKey, "alias")?.pin.scope.sessionKey).toBe(
			scope.sessionKey,
		);
		db.prepare("UPDATE session_transcripts SET turn_storage=2 WHERE agent_id=? AND session_key=?").run(
			scope.agentId,
			scope.sessionKey,
		);
		expect(readTranscriptMetadata(owner, scope.agentId, scope.sessionKey, "alias")).toBeUndefined();
		expect(readTranscriptMetadata(owner, scope.agentId, "alias")?.pin.scope.sessionKey).toBe("alias");
	} finally {
		handle.close();
	}
});

test("rejects another scope and both revisions of a changed transcript", () => {
	const { handle, db, owner, merge } = fixture();
	try {
		merge("User: original");
		db.prepare("UPDATE session_transcripts SET turn_storage=0,content=? WHERE agent_id=? AND session_key=?").run(
			"User: original",
			"bob",
			scope.sessionKey,
		);
		const rows = readTranscriptMetadata(owner, scope.agentId, scope.sessionKey)?.pin;
		const legacy = readTranscriptMetadata(owner, "bob", scope.sessionKey)?.pin;
		if (!rows || !legacy) throw new Error("Expected both transcripts");
		expect(() =>
			readPinnedTranscriptPage(owner, { ...rows, scope: { ...rows.scope, agentId: "bob" } }, "forward", 4, null),
		).toThrow("Transcript changed");
		const page = readPinnedTranscriptPage(owner, rows, "forward", 4, null);
		const legacyPage = readPinnedTranscriptPage(owner, legacy, "forward", 4, null);
		appendTranscriptTurn(owner, scope, rows.revision, { role: "assistant", content: "new" }, now);
		db.prepare("UPDATE session_transcripts SET content=?,content_hash=? WHERE agent_id=? AND session_key=?").run(
			"User: modified",
			"changed",
			"bob",
			scope.sessionKey,
		);
		expect(() => readPinnedTranscriptPage(owner, rows, "forward", 10, page.cursor)).toThrow("Transcript changed");
		expect(() => readPinnedTranscriptPage(owner, legacy, "forward", 10, legacyPage.cursor)).toThrow(
			"Transcript changed",
		);
	} finally {
		handle.close();
	}
});

for (const changes of [1, 3])
	test(`restarts a read whose transcript changed ${changes} times between pages`, async () => {
		const { handle, owner, merge, render } = fixture();
		try {
			const base = `User: ${"long ".repeat(300_000)}`;
			merge(base);
			let attempts = 0;
			const read = retryTranscriptRead(async () => {
				const metadata = readTranscriptMetadata(owner, scope.agentId, scope.sessionKey);
				if (!metadata) throw new Error("Expected a transcript");
				attempts++;
				let pages = 0;
				const page = transcriptPageReader(async (request) => {
					if (pages++ === 1 && attempts <= changes)
						appendTranscriptTurn(
							owner,
							scope,
							metadata.pin.revision,
							{ role: "assistant", content: `new ${attempts}` },
							now,
						);
					return executeTranscriptRead(owner, request);
				}, metadata.pin);
				return await transcriptPagesText(readTranscriptPages(page, "forward", metadata.pin.bytes));
			});
			if (changes === 3) await expect(read).rejects.toBeInstanceOf(TranscriptReadChanged);
			else {
				const text = await read;
				expect(text === render()).toBe(true);
				expect(text.endsWith("Assistant: new 1")).toBe(true);
			}
			expect(attempts).toBe(changes === 3 ? 3 : 2);
		} finally {
			handle.close();
		}
	});
