import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Whoami } from "@/lib/session";

const admin: Whoami = {
	organization: { name: "Acme", agentModel: "personal" },
	user: {
		id: "olivia",
		username: "olivia",
		displayName: "Olivia",
		email: null,
		role: "admin",
		compliance: false,
		groups: [],
	},
	agents: { defaultRead: "default", defaultWrite: "personal-olivia" },
	credential: { id: "session-olivia", kind: "session", expiresAt: null },
};

if (!process.env.SIGNET_OPERATOR_UI_CHILD) {
	test("operator first-run browser fixture", () => {
		const child = spawnSync(process.execPath, ["test", import.meta.filename], {
			env: { ...process.env, SIGNET_OPERATOR_UI_CHILD: "1" },
			encoding: "utf8",
			timeout: 20000,
		});
		expect(child.status, child.stdout + child.stderr).toBe(0);
	}, 25000);
} else {
	const dom = new Window({ url: "http://localhost/" });
	const originalFetch = globalThis.fetch;
	let createRoot: typeof import("react-dom/client").createRoot;
	let OperatorOnboardingGate: typeof import("./operator").OperatorOnboardingGate;
	let ViewProvider: typeof import("@/lib/view-context").ViewProvider;
	const settings = {
		inference: { provider: "none" as const, model: "", endpoint: null, credentialRef: null, allowRemote: false },
		embedding: { provider: "none" as const, model: "", dimensions: 768, endpoint: null, credentialRef: null },
		instructions: "",
		sourcesDefaults: { agentId: "default", classificationId: null },
	};
	let complete = false;
	let failComplete = false;
	const queued = { status: "queued", to: "sam@acme.example" } as const;
	const unsent = { status: "not_sent", reason: "email_not_configured" } as const;
	let delivery: typeof queued | typeof unsent = unsent;
	const writes: Array<{ path: string; body: unknown }> = [];
	beforeAll(async () => {
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		for (const key of Object.getOwnPropertyNames(dom))
			if (!(key in globalThis)) Reflect.set(globalThis, key, Reflect.get(dom, key));
		({ createRoot } = await import("react-dom/client"));
		({ OperatorOnboardingGate } = await import("./operator"));
		({ ViewProvider } = await import("@/lib/view-context"));
		globalThis.fetch = async (input, init) => {
			const path = String(input);
			if (init?.body) writes.push({ path, body: JSON.parse(String(init.body)) });
			if (path === "/api/auth/whoami") return Response.json({ mode: "local", effectiveAccess: true });
			if (path === "/api/org/operator/settings") {
				if (init?.method === "PATCH") {
					if (failComplete) return Response.json({ error: "Operator settings are unavailable" }, { status: 503 });
					complete = true;
				}
				return Response.json({ ...settings, complete });
			}
			if (path === "/api/org/invites" && init?.method === "POST")
				return Response.json({
					inviteUrl: "https://acme.example/auth/invite/one-use",
					expiresAt: "2027-01-01",
					email: delivery,
				});
			throw new Error(`Unexpected request ${init?.method ?? "GET"} ${path}`);
		};
	});
	beforeEach(() => {
		complete = false;
		failComplete = false;
		writes.length = 0;
	});
	afterAll(() => {
		globalThis.fetch = originalFetch;
		dom.close();
	});
	const mount = async () => {
		const element = document.createElement("div");
		document.body.append(element);
		const root = createRoot(element);
		await act(async () =>
			root.render(
				<ViewProvider>
					<OperatorOnboardingGate whoami={admin}>
						{(takeover) => takeover ?? <p>Home with setup checklist</p>}
					</OperatorOnboardingGate>
				</ViewProvider>,
			),
		);
		await act(async () => {
			await Bun.sleep(20);
		});
		const click = async (text: string) => {
			const button = [...element.querySelectorAll("button")].find(
				(item) => item.textContent?.replace("→", "").trim() === text,
			);
			expect(button, text).toBeDefined();
			await act(async () => {
				button?.click();
				await Bun.sleep(20);
			});
		};
		return { element, root, click };
	};
	test("first run keeps the invite step open and says so when completion is not recorded", async () => {
		failComplete = true;
		const { element, root, click } = await mount();
		try {
			await click("Open dashboard");
			expect(element.textContent).toContain("Operator settings are unavailable");
			expect(element.textContent).not.toContain("Home with setup checklist");
			failComplete = false;
			await click("Open dashboard");
			expect(element.textContent).toBe("Home with setup checklist");
		} finally {
			await act(async () => root.unmount());
			element.remove();
		}
	});
	test("first run shows one invite interstitial, then records completion and opens Home", async () => {
		const { element, root, click } = await mount();
		try {
			expect(element.querySelector("h1")?.textContent).toBe("Invite your team");
			expect(element.textContent).toContain("Acme is ready");
			expect(complete).toBe(false);
			await click("Create link");
			expect(writes).toContainEqual({ path: "/api/org/invites", body: { role: "member", groupIds: [] } });
			expect(element.textContent).toContain("https://acme.example/auth/invite/one-use");
			await click("Open dashboard");
			expect(writes.at(-1)).toEqual({
				path: "/api/org/operator/settings",
				body: { section: "complete", value: true },
			});
			expect(element.textContent).toBe("Home with setup checklist");
		} finally {
			await act(async () => root.unmount());
			element.remove();
		}
	});
	test.each([
		["queued", queued, "Email queued to sam@acme.example"],
		["not sent", unsent, "Email isn't set up, so send this link yourself."],
	])("an invitation whose email is %s says so and keeps the copy link", async (_state, outcome, shown) => {
		delivery = outcome;
		const { element, root, click } = await mount();
		try {
			await click("Create link");
			expect(element.textContent).toContain(shown);
			expect(element.textContent).toContain("https://acme.example/auth/invite/one-use");
			expect(element.textContent).not.toContain("Signet doesn't send email");
		} finally {
			await act(async () => root.unmount());
			element.remove();
		}
	});
	test("a claimed instance with completed first run renders Home immediately", async () => {
		complete = true;
		const { element, root } = await mount();
		try {
			expect(element.textContent).toBe("Home with setup checklist");
			expect(writes).toEqual([]);
		} finally {
			await act(async () => root.unmount());
			element.remove();
		}
	});
}
