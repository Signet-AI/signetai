import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindLocalEndpoint, localTransportIdentity } from "../http/server/local-endpoint";
import { resetSoloPassword } from "./organization-operations";
import { IdentityError } from "./organization-store";
import { localPrincipal } from "./principal";

const uid = process.getuid?.() ?? 0;

function post(path: string): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = request(
			{
				socketPath: path,
				path: "/api/org/password-reset",
				method: "POST",
				headers: { "content-type": "application/json" },
			},
			(res) => {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					text += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
			},
		);
		req.on("error", reject);
		req.end(JSON.stringify({ password: "short" }));
	});
}

test("solo password reset refuses a host identity that did not arrive on the private socket", async () => {
	const spoofed = { ...localPrincipal(), osIdentity: { uid, username: "owner" } };
	const refused = await resetSoloPassword(spoofed, { password: "a long enough replacement" }).catch(
		(error: unknown) => error,
	);
	expect(refused).toBeInstanceOf(IdentityError);
	expect(refused).toMatchObject({ status: 403, reason: "host_operation_local_only" });
});

test("a socket peer running as another uid never reaches solo password reset", async () => {
	const root = await mkdtemp(join(tmpdir(), "reset-peer-"));
	const path = join(root, "private", "daemon.sock");
	const outcomes: string[] = [];
	const served = async () => {
		const identity = localTransportIdentity();
		const principal = { ...localPrincipal(), ...(identity ? { osIdentity: identity } : {}) };
		const outcome = await resetSoloPassword(principal, { password: "short" }).then(
			() => "reset",
			(error: unknown) => (error instanceof IdentityError ? error.reason : "input_rejected"),
		);
		outcomes.push(outcome);
		return Response.json({ outcome });
	};
	try {
		const foreign = await bindLocalEndpoint(path, served, { peerUid: () => uid + 1 });
		try {
			const refused = await post(path);
			expect(refused.status).toBe(403);
			expect(JSON.parse(refused.body)).toMatchObject({ reason: "local_peer_refused" });
			expect(outcomes).toEqual([]);
		} finally {
			await foreign.close();
		}
		const owner = await bindLocalEndpoint(path, served, { peerUid: () => uid });
		try {
			expect(JSON.parse((await post(path)).body)).toEqual({ outcome: "input_rejected" });
			expect(outcomes).toEqual(["input_rejected"]);
		} finally {
			await owner.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
