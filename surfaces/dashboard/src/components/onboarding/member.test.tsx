import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Whoami } from "@/lib/session";

const whoami: Whoami = {
	organization: { name: "Acme", agentModel: "personal", agentId: "default", solo: false },
	user: {
		id: "alice",
		username: "alice",
		displayName: "Alice",
		email: null,
		role: "member",
		compliance: false,
		groups: [{ id: "eng", name: "Engineering", role: "member" }],
	},
	agents: { defaultRead: "default", defaultWrite: "personal-alice" },
	credential: { id: "session-alice", kind: "session", expiresAt: null },
};
if (!process.env.SIGNET_MEMBER_ONBOARDING_TEST_CHILD) {
	test("member onboarding browser fixture", () => {
		const result = spawnSync(process.execPath, ["test", import.meta.filename], {
			env: { ...process.env, SIGNET_MEMBER_ONBOARDING_TEST_CHILD: "1" },
			encoding: "utf8",
			timeout: 20_000,
		});
		expect(result.status, result.stdout + result.stderr).toBe(0);
	}, 25_000);
} else {
	const dom = new Window({ url: "http://localhost/" });
	const originalFetch = globalThis.fetch;
	let createRoot: typeof import("react-dom/client").createRoot;
	let MemberOnboarding: typeof import("./member").MemberOnboarding;
	let OrganizationOnboardingGate: typeof import("./member").OrganizationOnboardingGate;
	let OnboardingEntry: typeof import("./entry").OnboardingEntry;
	const calls: string[] = [];
	let failAcknowledgement = true;
	let completed = 0;
	const bodies: Array<{ path: string; body: unknown }> = [];
	beforeAll(async () => {
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		Reflect.set(globalThis, "Event", dom.Event);
		for (const key of Object.getOwnPropertyNames(dom))
			if (!(key in globalThis)) Reflect.set(globalThis, key, Reflect.get(dom, key));
		({ createRoot } = await import("react-dom/client"));
		({ MemberOnboarding, OrganizationOnboardingGate } = await import("./member"));
		({ OnboardingEntry } = await import("./entry"));
		globalThis.fetch = async (input, init) => {
			const path = String(input);
			calls.push(`${init?.method ?? "GET"} ${path}`);
			if (init?.body) bodies.push({ path, body: JSON.parse(String(init.body)) });
			if (path === "/api/auth/whoami") return Response.json({ mode: "local", effectiveAccess: true });
			if (path === "/api/auth/onboarding") {
				if (!init?.method || init.method === "GET")
					return Response.json({ version: "organization-visibility-v1", acknowledged: false, complete: false });
				if (JSON.parse(String(init?.body)).action === "complete")
					return Response.json({ version: "organization-visibility-v1", acknowledged: true, complete: true });
				expect(JSON.parse(String(init?.body))).toEqual({
					action: "acknowledge",
					version: "organization-visibility-v1",
				});
				return failAcknowledgement
					? Response.json({ error: "Cannot record acknowledgement" }, { status: 503 })
					: Response.json({ version: "organization-visibility-v1", acknowledged: true, complete: false });
			}
			if (path === "/api/agents")
				return Response.json({
					agents: [
						{ id: "personal-alice", name: "Alice", kind: "personal", ownerUserId: "alice", canActAs: true },
						{ id: "team-eng", name: "Engineering", kind: "team", ownerGroupId: "eng", canActAs: true },
						{ id: "team-hr", name: "HR", kind: "team", ownerGroupId: "hr", canActAs: false },
						{ id: "default", name: "Organization", kind: "organization", canActAs: true },
					],
				});
			throw new Error(`Unexpected request: ${path}`);
		};
	});
	beforeEach(() => {
		calls.length = 0;
		bodies.length = 0;
		completed = 0;
		failAcknowledgement = true;
	});
	afterAll(() => {
		globalThis.fetch = originalFetch;
		dom.close();
	});
	const mount = () => {
		const element = document.createElement("div");
		document.body.append(element);
		const root = createRoot(element);
		const button = (text: string) =>
			[...element.querySelectorAll("button")].find(
				(item) =>
					item.querySelector("strong")?.textContent === text || item.textContent?.replace("→", "").trim() === text,
			);
		const click = async (text: string) => {
			const target = button(text);
			expect(target, text).toBeDefined();
			await act(async () => target?.click());
		};
		return { element, root, button, click };
	};
	test("three-way entry preserves the personal flow and keeps remote setup explicit", async () => {
		const { element, root, click } = mount();
		try {
			await act(async () => root.render(<OnboardingEntry personal={<p>Unchanged personal flow</p>} />));
			expect(element.querySelector("section.onboarding")).not.toBeNull();
			expect(element.querySelectorAll(".choice")).toHaveLength(3);
			expect(element.textContent).toContain("Personal workspace");
			expect(element.textContent).toContain("Join an organization");
			expect(element.textContent).toContain("Host an organization instance");
			await click("Join an organization");
			await click("Continue");
			expect(element.textContent).toContain("signet setup --join");
			expect(element.textContent).toContain("Your local workspace is never replaced");
			await click("Back");
			await click("Host an organization instance");
			await click("Continue");
			expect(element.textContent).toContain("signet setup --host");
			expect(element.textContent).toContain("hybrid");
			await click("Back");
			await click("Personal workspace");
			await click("Continue");
			expect(element.textContent).toBe("Unchanged personal flow");
			expect(calls).toEqual([]);
		} finally {
			await act(async () => root.unmount());
			element.remove();
		}
	});
	test("local mode bypasses organization onboarding without making a request", async () => {
		const { element, root } = mount();
		try {
			await act(async () =>
				root.render(
					<OrganizationOnboardingGate whoami={null}>
						{(takeover) => takeover ?? <p>Existing personal onboarding</p>}
					</OrganizationOnboardingGate>,
				),
			);
			expect(element.textContent).toBe("Existing personal onboarding");
			expect(calls).toEqual([]);
			await act(async () =>
				root.render(
					<OrganizationOnboardingGate whoami={whoami}>
						{(takeover) => takeover ?? <p>Dashboard must wait</p>}
					</OrganizationOnboardingGate>,
				),
			);
			expect(element.textContent).toContain("How sharing works in Acme");
			expect(element.textContent).not.toContain("Dashboard must wait");
		} finally {
			await act(async () => root.unmount());
			element.remove();
		}
	});
	test("member first run is one sharing screen and never waits for a harness", async () => {
		const { element, root, button, click } = mount();
		try {
			await act(async () =>
				root.render(
					<MemberOnboarding
						whoami={whoami}
						status={{ version: "organization-visibility-v1", acknowledged: true, complete: false }}
						onComplete={() => {
							completed++;
						}}
					/>,
				),
			);
			expect(element.textContent).toContain("Engineering");
			expect(element.textContent).not.toContain("HR");
			for (const removed of ["About you", "Connect your harnesses", "First memory", "Summary", "signet connect"])
				expect(element.textContent).not.toContain(removed);
			expect(button("Continue to Acme")?.disabled).toBe(false);
			await click("Continue to Acme");
			expect(completed).toBe(1);
			expect(bodies).toEqual([{ path: "/api/auth/onboarding", body: { action: "complete" } }]);
			expect(calls.some((call) => call.includes("connector-keys"))).toBe(false);
		} finally {
			await act(async () => root.unmount());
			element.remove();
		}
	});
	test("visibility acknowledgement cannot be skipped or accepted only in the browser", async () => {
		const { element, root, button, click } = mount();
		try {
			await act(async () => {
				root.render(
					<MemberOnboarding
						whoami={whoami}
						status={{ version: "organization-visibility-v1", acknowledged: false, complete: false }}
						onComplete={() => {
							completed++;
						}}
					/>,
				);
			});
			expect(element.textContent).toContain("How sharing works in Acme");
			expect(element.textContent).toContain("The organization can read it unless it's hidden");
			expect(element.textContent).not.toContain("Skip");
			expect(button("Continue to Acme")?.disabled).toBe(true);
			const toggle = element.querySelector<HTMLButtonElement>('button[role="switch"]');
			expect(toggle).not.toBeNull();
			await act(async () => {
				toggle?.click();
			});
			await click("Continue to Acme");
			expect(element.textContent).toContain("Cannot record acknowledgement");
			expect(completed).toBe(0);
			expect(bodies.some((entry) => Reflect.get(Object(entry.body), "action") === "complete")).toBe(false);
			failAcknowledgement = false;
			await click("Continue to Acme");
			expect(completed).toBe(1);
			expect(bodies.at(-1)).toEqual({ path: "/api/auth/onboarding", body: { action: "complete" } });
		} finally {
			await act(async () => root.unmount());
			element.remove();
		}
	});
}
