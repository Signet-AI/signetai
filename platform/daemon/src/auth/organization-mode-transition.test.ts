import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import {
	admitUnderAuthority,
	applyOrganizationMode,
	registerOrganizationModeApplier,
	switchAuthority,
} from "./organization-mode-transition";

const turn = () => new Request("http://127.0.0.1:3850/api/hooks/user-prompt-submit", { method: "POST" });
const read = () => new Request("http://127.0.0.1:3850/api/memories", { method: "GET" });

test("a switch waits for admitted turns and holds later requests until the new authority is in place", async () => {
	const events: string[] = [];
	let authority = "org";
	let finishAdmitted = () => {};
	const admitted = admitUnderAuthority(turn(), async () => {
		events.push(`admitted:${authority}`);
		await new Promise<void>((resolve) => {
			finishAdmitted = resolve;
		});
		events.push(`admitted-done:${authority}`);
		return new Response("ok");
	});
	const switched = switchAuthority(5_000, async () => {
		events.push("switch");
		authority = "local";
		return authority;
	});
	await Bun.sleep(10);
	const late = admitUnderAuthority(turn(), () => {
		events.push(`late:${authority}`);
		return new Response("ok");
	});
	const other = admitUnderAuthority(read(), () => {
		events.push(`read:${authority}`);
		return new Response("ok");
	});
	await Bun.sleep(10);
	expect(events).toEqual(["admitted:org"]);
	finishAdmitted();
	expect(await switched).toBe("local");
	const statuses = await Promise.all([admitted, late, other].map(async (response) => (await response).status));
	expect(statuses).toEqual([200, 200, 200]);
	expect(events).toEqual(["admitted:org", "admitted-done:org", "switch", "late:local", "read:local"]);
});

test("a switch that cannot drain admitted turns changes nothing and releases held requests", async () => {
	let changed = false;
	let finishAdmitted = () => {};
	const admitted = admitUnderAuthority(
		turn(),
		() =>
			new Promise<Response>((resolve) => {
				finishAdmitted = () => resolve(new Response("ok"));
			}),
	);
	const switched = switchAuthority(50, async () => {
		changed = true;
	}).catch((error: unknown) => error);
	const held = admitUnderAuthority(read(), () => new Response("ok"));
	const failure = await switched;
	expect(failure).toMatchObject({ status: 503, reason: "authority_busy" });
	expect(changed).toBe(false);
	expect((await held).status).toBe(200);
	finishAdmitted();
	expect((await admitted).status).toBe(200);
});

test("the mode applier never inherits the async context of the request that triggered it", async () => {
	const requester = new AsyncLocalStorage<string>();
	const seen: (string | undefined)[] = [];
	let later: Promise<string | undefined> = Promise.resolve(undefined);
	registerOrganizationModeApplier(async () => {
		seen.push(requester.getStore());
		later = new Promise((resolve) => setTimeout(() => resolve(requester.getStore()), 1));
		return { mode: "team", listeners: { bound: [], failed: [] } };
	});
	try {
		await requester.run("local-socket-peer", () => applyOrganizationMode("team"));
		expect(seen).toEqual([undefined]);
		expect(await later).toBeUndefined();
	} finally {
		registerOrganizationModeApplier(null);
	}
});
