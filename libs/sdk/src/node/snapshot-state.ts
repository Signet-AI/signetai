import { attempt } from "@signet/core/attempt";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { atomicPrivateWrite, readPrivate } from "@signet/core/private-state";
import { SignetError } from "../errors.js";

function digest(scope: string, offset: number, sha256: string): string {
	return createHash("sha256")
		.update(JSON.stringify([scope, offset, sha256]))
		.digest("hex");
}

export interface SnapshotAcknowledgment {
	readonly offset: number;
	readonly sha256: string;
}
export async function snapshotState(
	directory: string | undefined,
	origin: string | undefined,
	body: object,
): Promise<{
	readonly acknowledged: SnapshotAcknowledgment | null;
	accept(value: unknown, expected: SnapshotAcknowledgment): Promise<void>;
} | null> {
	const agent = "agentId" in body ? body.agentId : "agent_id" in body ? body.agent_id : undefined;
	const session = "sessionKey" in body ? body.sessionKey : "sessionId" in body ? body.sessionId : undefined;
	if (!directory || !origin || typeof agent !== "string" || !agent || typeof session !== "string" || !session)
		return null;
	const scope = createHash("sha256")
		.update(JSON.stringify([origin, agent, session]))
		.digest("hex");
	const file = join(directory, `${scope}.json`);
	const raw = await readPrivate(file, 4096);
	const value = raw === null ? null : attempt<unknown>(() => JSON.parse(raw));
	const candidate =
		typeof value === "object" &&
		value !== null &&
		"version" in value &&
		value.version === 1 &&
		"scope" in value &&
		value.scope === scope &&
		"offset" in value &&
		typeof value.offset === "number" &&
		Number.isSafeInteger(value.offset) &&
		value.offset >= 0 &&
		value.offset <= 256 * 1024 * 1024 &&
		"sha256" in value &&
		typeof value.sha256 === "string" &&
		/^[a-f0-9]{64}$/.test(value.sha256)
			? { offset: value.offset, sha256: value.sha256 }
			: null;
	const acknowledged =
		candidate &&
		typeof value === "object" &&
		value !== null &&
		"checksum" in value &&
		value.checksum === digest(scope, candidate.offset, candidate.sha256)
			? candidate
			: null;
	return {
		acknowledged,
		async accept(response, expected) {
			if (
				typeof response !== "object" ||
				response === null ||
				!("transcriptOffset" in response) ||
				!("transcriptSha256" in response)
			)
				return;
			if (
				!("queued" in response) ||
				response.queued !== true ||
				response.transcriptOffset !== expected.offset ||
				response.transcriptSha256 !== expected.sha256
			)
				throw new SignetError(
					"Transcript acknowledgment does not match the captured source",
					"transcript_acknowledgment_mismatch",
				);
			await atomicPrivateWrite(
				file,
				JSON.stringify({ version: 1, scope, ...expected, checksum: digest(scope, expected.offset, expected.sha256) }),
			);
		},
	};
}
