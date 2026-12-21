import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { Hono } from "hono";
import { SignetClient } from "../../../../../libs/sdk/src/index";
import { closeDbAccessor } from "../../db/owner/accessor";
import { closeDbOwner } from "../../db/owner/runtime";
import { reloadAuthState } from "../routes/state";

const previous = process.env.SIGNET_PATH;
let dir = "";

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "signet-sdk-contract-"));
	process.env.SIGNET_PATH = dir;
	await initTestDbAccessor(resolveWorkspaceLayout(dir).database);
	reloadAuthState(dir);
});

afterAll(async () => {
	await closeDbAccessor();
	await closeDbOwner();
	if (previous === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previous;
	rmSync(dir, { recursive: true, force: true });
});

function methodNames(value: object): readonly string[] {
	const names = new Set<string>();
	for (let proto: object | null = Object.getPrototypeOf(value); proto && proto !== Object.prototype; ) {
		for (const name of Object.getOwnPropertyNames(proto)) if (name !== "constructor") names.add(name);
		proto = Object.getPrototypeOf(proto);
	}
	return [...names].sort();
}

test("every SDK method calls a route the daemon serves", async () => {
	const { app } = await import("../../daemon");
	const served = new Hono();
	for (const route of app.routes) {
		if (route.method === "ALL" && route.path.includes("*")) continue;
		served.on(route.method, route.path, (c) => c.text("served"));
	}
	const calls: { readonly method: string; readonly path: string; readonly sdk: string }[] = [];
	let current = "";
	const realFetch = globalThis.fetch;
	globalThis.fetch = Object.assign(
		async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const request = new Request(input, init);
			calls.push({ method: request.method, path: new URL(request.url).pathname, sdk: current });
			return Response.json({});
		},
		{ preconnect: realFetch.preconnect },
	);
	const client = new SignetClient({ daemonUrl: "http://sdk-contract.invalid", retries: 0, timeoutMs: 1000 });
	try {
		for (const name of methodNames(client)) {
			const method: unknown = Reflect.get(client, name);
			if (typeof method !== "function") continue;
			current = name;
			const args = Array.from({ length: Math.max(method.length, 1) }, () => "fixture");
			await Promise.race([
				Promise.resolve()
					.then(() => Reflect.apply(method, client, args))
					.catch(() => undefined),
				Bun.sleep(250),
			]);
		}
	} finally {
		globalThis.fetch = realFetch;
	}
	expect(calls.length).toBeGreaterThan(50);
	const missing: string[] = [];
	for (const call of calls) {
		const response = await served.request(call.path, { method: call.method });
		if (response.status === 404) missing.push(`${call.sdk}: ${call.method} ${call.path}`);
	}
	expect(missing).toEqual([]);
}, 60_000);
