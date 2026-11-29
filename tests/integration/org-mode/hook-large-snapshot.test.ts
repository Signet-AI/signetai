import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "bun:test";
import { OrgDaemon } from "./daemon";
import { Fixture } from "./fixture";
import { request, success, text, until } from "./http";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
for (const [mebibytes, waitForCommit] of [
	[64, false],
	[2, true],
] as const) {
	test(`A21 admits a delta against a ${mebibytes} MiB ${waitForCommit ? "committed" : "pending"} snapshot`, async () => {
		const daemon = await OrgDaemon.create();
		try {
			const fixture = await Fixture.createIdentity(daemon),
				user = fixture.user("alice");
			const line = `User: ${"x".repeat(1000)}\nAssistant: ok\n`;
			const base = line.repeat(Math.floor((mebibytes * 1024 * 1024) / line.length));
			let prefix = "";
			for (const delta of [base, "User: next turn\n"]) {
				const declaration = success(
					await request(daemon.origin, "/api/hooks/session-end/uploads", user.connector, "POST", {
						agentId: user.agentId,
						sessionKey: "large-pending",
						harness: "codex",
						boundary: "turn",
						baseOffset: Buffer.byteLength(prefix),
						baseSha256: hash(prefix),
						totalBytes: Buffer.byteLength(delta),
						sha256: hash(delta),
					}),
					"large declaration",
				);
				const id = text(declaration.uploadId);
				for (let offset = 0; offset < delta.length; offset += 1024 * 1024) {
					const chunk = delta.slice(offset, offset + 1024 * 1024);
					const uploaded = await fetch(`${daemon.origin}/api/hooks/session-end/uploads/${id}`, {
						method: "PATCH",
						headers: {
							authorization: `Bearer ${user.connector.bearer}`,
							"content-type": "application/octet-stream",
							"upload-offset": String(offset),
							"upload-checksum": hash(chunk),
						},
						body: chunk,
					});
					assert.equal(uploaded.status, 200, await uploaded.text());
				}
				const result = await request(daemon.origin, "/api/hooks/session-end", user.connector, "POST", {
					agentId: user.agentId,
					sessionKey: "large-pending",
					harness: "codex",
					transcriptUpload: { uploadId: id },
				});
				assert.equal(result.status, 200, JSON.stringify(result.body));
				if (waitForCommit) {
					const job = text(success(result, "capture admission").transcriptCaptureJobId);
					await until(
						async () => {
							const status = success(
								await request(
									daemon.origin,
									`/api/hooks/transcript-capture/${job}?agentId=${user.agentId}`,
									user.connector,
								),
								"capture status",
							);
							if (status.status === "dead") throw new Error(String(status.error));
							return status.status === "completed";
						},
						"large canonical capture commit",
						60_000,
					);
				}
				prefix += delta;
			}
		} catch (error) {
			const diagnostic = `${daemon.stdout}\n${daemon.stderr}`
				.split("\n")
				.filter((line) => /Error|Transcript|Session end|DB owner/.test(line))
				.join("\n");
			throw new Error(`${error instanceof Error ? error.message : String(error)}\n${diagnostic}`, { cause: error });
		} finally {
			await daemon.dispose();
		}
	}, 180_000);
}
