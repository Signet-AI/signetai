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
const member: Whoami = { ...admin, user: { ...admin.user, id: "alice", role: "member" } };

if (!process.env.SIGNET_FIRST_RUN_HOME_CHILD) {
	test("first-run Home browser fixture", () => {
		const child = spawnSync(process.execPath, ["test", import.meta.filename], {
			env: { ...process.env, SIGNET_FIRST_RUN_HOME_CHILD: "1" },
			encoding: "utf8",
			timeout: 20000,
		});
		expect(child.status, child.stdout + child.stderr).toBe(0);
	}, 25000);
} else {
	const dom = new Window({ url: "http://localhost/" });
	const originalFetch = globalThis.fetch;
	let createRoot: typeof import("react-dom/client").createRoot;
	let firstRun: typeof import("./first-run-home");
	let home: typeof import("@/components/home/first-run");
	let ViewProvider: typeof import("@/lib/view-context").ViewProvider;
	let connectorUsed = false;
	const requests: string[] = [];
	beforeAll(async () => {
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		for (const key of Object.getOwnPropertyNames(dom))
			if (!(key in globalThis)) Reflect.set(globalThis, key, Reflect.get(dom, key));
		({ createRoot } = await import("react-dom/client"));
		firstRun = await import("./first-run-home");
		home = await import("@/components/home/first-run");
		({ ViewProvider } = await import("@/lib/view-context"));
		globalThis.fetch = async (input) => {
			const path = String(input);
			requests.push(path);
			if (path === "/api/auth/whoami") return Response.json({ mode: "local", effectiveAccess: true });
			if (path === "/api/org/operator/settings")
				return Response.json({
					inference: { provider: "none", model: "", endpoint: null, credentialRef: null, allowRemote: false },
					embedding: { provider: "none", model: "", dimensions: 768, endpoint: null, credentialRef: null },
					instructions: "Write in plain English.",
					sourcesDefaults: { agentId: "default", classificationId: null },
					complete: true,
				});
			if (path === "/api/org/invites") return Response.json({ invites: [] });
			if (path === "/api/org/settings") return Response.json({ name: "Acme", oidc: null });
			if (path === "/api/org/groups") return Response.json({ groups: [{ id: "eng", name: "Engineering" }] });
			if (path === "/api/sources") return Response.json({ sources: [] });
			if (path === "/api/auth/connector-keys")
				return Response.json({
					keys: [{ id: "k1", last_used_at: connectorUsed ? "2026-12-01T00:00:00Z" : null, revoked_at: null }],
				});
			throw new Error(`Unexpected request ${path}`);
		};
	});
	beforeEach(() => {
		localStorage.clear();
		requests.length = 0;
		connectorUsed = false;
		history.replaceState(null, "", "/");
	});
	afterAll(() => {
		globalThis.fetch = originalFetch;
		dom.close();
	});
	function Checklist({ whoami }: { readonly whoami: Whoami }) {
		const checklist = firstRun.useOrganizationSetupChecklist(whoami);
		return checklist ? <home.HomeSetupChecklist checklist={checklist} /> : <p>No checklist</p>;
	}
	function Attention({ whoami }: { readonly whoami: Whoami }) {
		const entry = firstRun.useConnectHarnessAttention(whoami);
		return <home.HomeAttentionEntries entries={entry ? [entry] : []} />;
	}
	const render = async (node: React.ReactNode) => {
		const element = document.createElement("div");
		document.body.append(element);
		const root = createRoot(element);
		await act(async () => root.render(<ViewProvider>{node}</ViewProvider>));
		await act(async () => {
			await Bun.sleep(20);
		});
		return { element, root };
	};
	test("the setup checklist derives done states from instance data and deep-links into Settings", async () => {
		const { element, root } = await render(<Checklist whoami={admin} />);
		try {
			expect(element.textContent).toContain("Set up Acme");
			expect(element.textContent).toContain("2 of 6 done");
			const items = [...element.querySelectorAll("li")];
			expect(items.map((item) => item.querySelector("p")?.textContent)).toEqual([
				"Invite people",
				"Choose an AI provider",
				"Turn on single sign-on",
				"Create teams (done)",
				"Add shared sources",
				"Write organization instructions (done)",
			]);
			expect(items.map((item) => item.dataset.done)).toEqual(["false", "false", "false", "true", "false", "true"]);
			expect(element.textContent).toContain("Optional. Keyword search works now.");
			await act(async () => items[2]?.querySelector("button")?.click());
			expect(location.hash).toBe("#settings/authentication");
			await act(async () => items[1]?.querySelector("button")?.click());
			expect(location.hash).toBe("#settings/organization");
		} finally {
			await act(async () => root.unmount());
			element.remove();
		}
	});
	test("dismissing the checklist persists for that administrator and stops its requests", async () => {
		const first = await render(<Checklist whoami={admin} />);
		const dismiss = [...first.element.querySelectorAll("button")].find((item) => item.textContent === "Dismiss");
		await act(async () => dismiss?.click());
		expect(first.element.textContent).toBe("No checklist");
		expect(localStorage.getItem("signet.setupChecklist.dismissed.olivia")).toBe("1");
		await act(async () => first.root.unmount());
		first.element.remove();
		requests.length = 0;
		const second = await render(<Checklist whoami={admin} />);
		try {
			expect(second.element.textContent).toBe("No checklist");
			expect(requests.filter((path) => path !== "/api/auth/whoami")).toEqual([]);
		} finally {
			await act(async () => second.root.unmount());
			second.element.remove();
		}
	});
	test("members never see the operator checklist", async () => {
		const { element, root } = await render(<Checklist whoami={member} />);
		try {
			expect(element.textContent).toBe("No checklist");
			expect(requests.filter((path) => path.startsWith("/api/org/"))).toEqual([]);
		} finally {
			await act(async () => root.unmount());
			element.remove();
		}
	});
	test("connecting a harness is a Home attention item until a connector key is used", async () => {
		const waiting = await render(<Attention whoami={member} />);
		try {
			expect(waiting.element.textContent).toContain("Connect a harness");
			expect(waiting.element.textContent).toContain("signet login http://localhost");
		} finally {
			await act(async () => waiting.root.unmount());
			waiting.element.remove();
		}
		connectorUsed = true;
		const connected = await render(<Attention whoami={member} />);
		try {
			expect(connected.element.textContent).toBe("");
		} finally {
			await act(async () => connected.root.unmount());
			connected.element.remove();
		}
	});
}
