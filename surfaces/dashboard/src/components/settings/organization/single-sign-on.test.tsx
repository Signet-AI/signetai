import { spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { installDashboardDomGlobals } from "@/test/dom-globals";

if (!process.env.SIGNET_SINGLE_SIGN_ON_TEST_CHILD) {
	test("single sign-on profile browser fixture", () => {
		const child = spawnSync(process.execPath, ["test", import.meta.filename], {
			env: { ...process.env, SIGNET_SINGLE_SIGN_ON_TEST_CHILD: "1" },
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(child.status, child.stdout + child.stderr).toBe(0);
	}, 35_000);
} else {
	const dom = new Window({ url: "http://localhost/#settings/profile" });
	const originalFetch = globalThis.fetch;
	const LINKED = {
		identityProvider: { kind: "oidc", issuer: "https://idp.example" },
		passwordSet: true,
		singleSignOn: { status: "linked", canUnlink: true },
	};
	const UNLINKED = {
		identityProvider: null,
		passwordSet: true,
		singleSignOn: { status: "unlinked", canUnlink: false },
	};
	const whoami = {
		mode: "team",
		authenticated: true,
		effectiveAccess: true,
		accessMode: "authenticated",
		organization: { name: "Acme", agentModel: "personal", agentId: "default" },
		user: { id: "usr_alice", username: "alice", displayName: "Alice", email: null, role: "member", groups: [] },
		credential: { id: "ses_browser", kind: "session", expiresAt: new Date(Date.now() + 600_000).toISOString() },
		agents: { defaultRead: "default", defaultWrite: "alice" },
		permissions: ["recall"],
		providers: [{ id: "password" }],
	};
	const authorizeUrl = `https://idp.example/authorize?redirect_uri=${encodeURIComponent("http://localhost/api/auth/sso/callback")}`;
	let restore = () => {};
	let profile: () => Response = () => Response.json({});
	let answer: () => Response | Promise<Response> = () => Response.json({});
	let posts: string[] = [];
	let signal: AbortSignal | null | undefined;
	const visited: string[] = [];
	let show: () => Promise<void>;
	let leave: () => Promise<void>;
	const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
	const page = () => document.body.textContent ?? "";
	const button = (text: string) =>
		[...document.body.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);
	const passwordField = () => document.body.querySelector<HTMLInputElement>("#identity-password");
	const confirm = async (action: string, times = 1) => {
		await act(async () => button(action)?.click());
		const field = passwordField();
		if (!field) throw new Error("Missing password field");
		await act(async () => {
			Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, "test password");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			for (let index = 0; index < times; index++)
				field.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		await settle();
	};
	beforeAll(async () => {
		restore = installDashboardDomGlobals(dom);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		for (const key of Object.getOwnPropertyNames(dom))
			if (!(key in globalThis)) Reflect.set(globalThis, key, Reflect.get(dom, key));
		Reflect.set(location, "assign", (url: string) => visited.push(url));
		globalThis.fetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const path = String(input);
				if (path === "/api/auth/whoami") return Response.json(whoami);
				if (path === "/api/auth/profile") return profile();
				if (path.startsWith("/api/auth/identity/")) {
					posts.push(path);
					signal = init?.signal;
					return answer();
				}
				throw new Error(`Unexpected request ${init?.method} ${path}`);
			},
			{ preconnect: originalFetch.preconnect },
		);
		const { createRoot } = await import("react-dom/client");
		const { refreshSession } = await import("@/lib/session");
		const { ViewProvider } = await import("@/lib/view-context");
		const { ProfileSection } = await import("./account");
		await refreshSession();
		let root: ReturnType<typeof createRoot> | null = null;
		show = async () => {
			const element = document.createElement("div");
			document.body.append(element);
			root = createRoot(element);
			await act(async () =>
				root?.render(
					<ViewProvider>
						<ProfileSection title="Profile" description="Your name" />
					</ViewProvider>,
				),
			);
			await settle();
		};
		leave = async () => {
			await act(async () => root?.unmount());
			root = null;
			document.body.replaceChildren();
		};
	});
	beforeEach(() => {
		posts = [];
		visited.length = 0;
		profile = () => Response.json({ user: whoami.user, editableFields: [], ...UNLINKED });
	});
	afterEach(() => leave());
	afterAll(() => {
		globalThis.fetch = originalFetch;
		restore();
		dom.close();
	});
	const stored = (value: object) => {
		profile = () => Response.json({ user: whoami.user, editableFields: [], ...value });
	};

	test("the profile of an older server renders without single sign-on", async () => {
		stored({ identityProvider: null });
		await show();
		expect(page()).toContain("Username");
		expect(button("Change password")).toBeDefined();
		expect(page()).not.toContain("Single sign-on");
	});

	test("submitting twice asks once and goes to the provider once", async () => {
		answer = () => Response.json({ url: authorizeUrl });
		await show();
		await confirm("Link…", 2);
		expect(posts).toEqual(["/api/auth/identity/link"]);
		expect(visited).toEqual([authorizeUrl]);
	});

	test("going back from the provider shows the current state and can start again", async () => {
		const restored = (persisted: boolean) =>
			act(async () => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted })));
		answer = () => Response.json({ url: authorizeUrl });
		await show();
		await confirm("Link…");
		await restored(false);
		expect(passwordField()).not.toBeNull();
		await restored(true);
		await settle();
		expect(passwordField()).toBeNull();
		await confirm("Link…");
		expect(visited).toEqual([authorizeUrl, authorizeUrl]);
		stored(LINKED);
		await restored(true);
		await settle();
		expect(button("Unlink…")).toBeDefined();
	});

	test("nobody is sent to the provider after leaving the page", async () => {
		let release = (_response: Response) => {};
		answer = () =>
			new Promise<Response>((resolve) => {
				release = resolve;
			});
		await show();
		await confirm("Link…");
		expect(posts).toHaveLength(1);
		await leave();
		expect(signal?.aborted).toBe(true);
		release(Response.json({ url: authorizeUrl }));
		await settle();
		expect(visited).toEqual([]);
	});

	test.each([
		["Unlink…", LINKED, UNLINKED, "not_linked", "Your account is not linked", "Link…"],
		["Link…", UNLINKED, LINKED, "already_linked", "Your account is already linked", "Unlink…"],
	])(
		"%s on an outdated page shows the error and the current state",
		async (action, before, after, reason, error, next) => {
			stored(before);
			await show();
			stored(after);
			answer = () => Response.json({ error, reason }, { status: 409 });
			await confirm(action);
			expect(page()).toContain(error);
			expect(passwordField()).toBeNull();
			expect(button(action)).toBeUndefined();
			expect(button(next)).toBeDefined();
		},
	);

	test("the refusal is still there after the profile failed to load once", async () => {
		stored(LINKED);
		await show();
		profile = () => Response.json({ error: "database busy" }, { status: 500 });
		answer = () => Response.json({ error: "Your account is not linked", reason: "not_linked" }, { status: 409 });
		await confirm("Unlink…");
		stored(UNLINKED);
		await act(async () => button("Retry")?.click());
		await settle();
		expect(button("Link…")).toBeDefined();
		expect(page()).toContain("Your account is not linked");
	});

	const stalled = () =>
		new Promise<never>((_resolve, reject) => {
			signal?.addEventListener("abort", () => reject(signal?.reason));
		});
	test.each<[string, () => Response | Promise<Response>]>([
		["never comes", stalled],
		["stops halfway", () => Object.assign(Response.json({}), { json: stalled })],
		["is refused by the network", () => Promise.reject(new TypeError("Failed to fetch"))],
	])("an answer that %s closes the dialog and shows the real state", async (_case, missing) => {
		const timeout = AbortSignal.timeout;
		const limits: number[] = [];
		AbortSignal.timeout = (ms) => {
			limits.push(ms);
			return timeout.call(AbortSignal, ms === 30_000 ? 1 : ms);
		};
		try {
			answer = missing;
			stored(LINKED);
			await show();
			stored(UNLINKED);
			await confirm("Unlink…");
			await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
			expect(limits).toContain(30_000);
			expect(passwordField()).toBeNull();
			expect(page()).toContain("The answer from Signet did not arrive");
			expect(button("Unlink…")).toBeUndefined();
			answer = () => Response.json({ url: authorizeUrl });
			await confirm("Link…");
			expect(visited).toEqual([authorizeUrl]);
		} finally {
			AbortSignal.timeout = timeout;
		}
	});

	test("a wrong password keeps the dialog, and closing it drops the error", async () => {
		answer = () =>
			Response.json(
				{ error: "The password is wrong", reason: "wrong_password", required: "The password is wrong" },
				{ status: 403 },
			);
		await show();
		await confirm("Link…");
		expect(passwordField()).not.toBeNull();
		expect(page().split("The password is wrong")).toHaveLength(2);
		await act(async () => button("Cancel")?.click());
		expect(page()).not.toContain("The password is wrong");
	});

	test("a former provider offers only steps that work", async () => {
		stored({ ...LINKED, singleSignOn: { status: "other_provider", canUnlink: false } });
		await show();
		expect(page()).toContain("while password sign-in is on and Require single sign-on is off");
		await leave();
		stored({ ...LINKED, passwordSet: false, singleSignOn: { status: "other_provider", canUnlink: false } });
		await show();
		expect(page()).toContain("clear this account's email address and send you a new invitation");
		expect(button("Unlink…")).toBeUndefined();
	});

	test("a profile that cannot be read says so and loads on retry", async () => {
		profile = () => Response.json({ error: "database busy" }, { status: 500 });
		await show();
		expect(page()).toContain("Updates unavailable");
		stored(UNLINKED);
		await act(async () => button("Retry")?.click());
		await settle();
		expect(button("Link…")).toBeDefined();
	});
}
