import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { installDashboardDomGlobals } from "@/test/dom-globals";

if (!process.env.SIGNET_UNAUTHORIZED_SESSION_CHILD) {
	test("unauthorized session fixture", () => {
		const result = spawnSync(process.execPath, ["test", import.meta.filename], {
			env: { ...process.env, SIGNET_UNAUTHORIZED_SESSION_CHILD: "1" },
			encoding: "utf8",
			timeout: 20_000,
		});
		expect(result.status, result.stdout + result.stderr).toBe(0);
	}, 25_000);
} else {
	let restore = () => {};
	let session: typeof import("./session");
	const originalFetch = globalThis.fetch;
	let accepted = false;
	const expiresAt = new Date(Date.now() + 600_000).toISOString();
	const methods = { mode: "team", organization: { name: "Beta", claimed: true }, providers: [{ id: "password" }] };
	beforeAll(async () => {
		restore = installDashboardDomGlobals(new Window({ url: "http://127.0.0.1:3872/" }));
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const path = String(input);
			if (path === "/api/auth/methods") return Response.json(methods);
			if (path === "/api/auth/login") {
				accepted = true;
				return Response.json({ expiresAt, csrf: "csrf" });
			}
			if (path === "/api/auth/whoami" && accepted)
				return Response.json({
					mode: "team",
					authenticated: true,
					effectiveAccess: true,
					accessMode: "authenticated",
					organization: { name: "Beta", agentModel: "personal", agentId: "default" },
					user: {
						id: "usr_b",
						username: "admin",
						displayName: "Beta Admin",
						email: null,
						role: "admin",
						compliance: false,
						groups: [],
					},
					credential: { id: "ses_b", kind: "session", expiresAt },
					agents: { defaultRead: "default", defaultWrite: "admin" },
					permissions: ["recall"],
					providers: [{ id: "password" }],
				});
			return Response.json({ error: "invalid credential", reason: "invalid_credential" }, { status: 401 });
		}) as typeof fetch;
		session = await import("./session");
	});
	afterAll(() => {
		globalThis.fetch = originalFetch;
		restore();
	});
	test("a 401 from whoami at boot shows the sign-in screen instead of an unreachable app", async () => {
		await session.startSession();
		const state = session.currentSession();
		expect(state.kind).toBe("signed-out");
		if (state.kind !== "signed-out") return;
		expect(state.expired).toBe(false);
		expect(state.organizationName).toBe("Beta");
		expect(state.providers.map((provider) => provider.id)).toEqual(["password"]);
		expect(state.reason).toBe("Your saved sign-in is no longer valid. Sign in again.");
	});
	test("signing in after a rejected boot reaches the signed-in app", async () => {
		expect(await session.signInWithPassword("admin", "password")).toEqual({ ok: true });
		expect(session.currentSession().kind).toBe("signed-in");
	});
	test("a 401 mid-session opens the renewal dialog over the app", async () => {
		accepted = false;
		session.noteUnauthorized();
		await session.refreshSession();
		const state = session.currentSession();
		expect(state.kind).toBe("signed-out");
		if (state.kind !== "signed-out") return;
		expect(state.expired).toBe(true);
		expect(state.whoami?.user.displayName).toBe("Beta Admin");
		expect(state.reason).toBe("Your session ended. Sign in again.");
	});
}
