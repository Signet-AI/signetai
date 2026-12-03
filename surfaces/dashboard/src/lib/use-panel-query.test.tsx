import { spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactNode, useState } from "react";
import { installDashboardDomGlobals } from "@/test/dom-globals";

if (!process.env.SIGNET_PANEL_QUERY_TEST_CHILD) {
	test("panel query browser fixture", () => {
		const child = spawnSync(process.execPath, ["test", import.meta.filename], {
			env: { ...process.env, SIGNET_PANEL_QUERY_TEST_CHILD: "1" },
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(child.status, child.stdout + child.stderr).toBe(0);
	}, 35_000);
} else {
	const dom = new Window({ url: "http://localhost/" });
	const originalFetch = globalThis.fetch;
	const pending: { path: string; resolve: (body: unknown) => void }[] = [];
	const expiresAt = new Date(Date.now() + 600_000).toISOString();
	let signedIn = false;
	let createRoot: typeof import("react-dom/client").createRoot;
	let mounted: { render: (node: ReactNode) => Promise<void>; unmount: () => void; element: HTMLElement } | null = null;
	let restore = () => {};
	beforeAll(async () => {
		restore = installDashboardDomGlobals(dom);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		for (const key of Object.getOwnPropertyNames(dom))
			if (!(key in globalThis)) Reflect.set(globalThis, key, Reflect.get(dom, key));
		({ createRoot } = await import("react-dom/client"));
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const path = String(input);
			if (path === "/api/auth/whoami")
				return Response.json(
					signedIn
						? {
								mode: "team",
								authenticated: true,
								effectiveAccess: true,
								accessMode: "authenticated",
								organization: { name: "Acme", agentModel: "personal", agentId: "default" },
								user: {
									id: "usr_alice",
									username: "alice",
									displayName: "Alice",
									email: null,
									role: "member",
									compliance: false,
									groups: [],
								},
								credential: { id: "ses_browser", kind: "session", expiresAt, deviceId: null, harness: null },
								agents: { defaultRead: "agent-a", defaultWrite: "agent-a" },
								permissions: ["recall"],
								providers: [{ id: "password" }],
							}
						: { mode: "local", effectiveAccess: true },
				);
			return new Promise<Response>((resolve) => {
				pending.push({ path, resolve: (body) => resolve(Response.json(body)) });
			});
		}) as typeof fetch;
	});
	afterEach(async () => {
		const current = mounted;
		mounted = null;
		pending.length = 0;
		if (current) {
			await act(async () => current.unmount());
			current.element.remove();
		}
	});
	afterAll(() => {
		globalThis.fetch = originalFetch;
		restore();
		dom.close();
	});
	const render = async (node: ReactNode) => {
		const element = document.createElement("div");
		document.body.append(element);
		const root = createRoot(element);
		mounted = {
			render: async (next) => {
				await act(async () => root.render(next));
			},
			unmount: () => root.unmount(),
			element,
		};
		await mounted.render(node);
	};
	const answer = async (match: RegExp, body: unknown) => {
		const index = pending.findIndex((request) => match.test(request.path));
		if (index < 0)
			throw new Error(`No pending request for ${match}: ${pending.map((request) => request.path).join(", ")}`);
		const [request] = pending.splice(index, 1);
		await act(async () => {
			request?.resolve(body);
			await Bun.sleep(5);
		});
	};
	const loading = () =>
		document.body.querySelector('[role="status"][aria-label="Loading"]')?.getAttribute("aria-label") ?? null;
	const type = async (input: HTMLInputElement, value: string) => {
		await act(async () => {
			Reflect.get(Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value") ?? {}, "set")?.call(
				input,
				value,
			);
			input.dispatchEvent(new dom.Event("input", { bubbles: true }));
		});
	};

	test("typing in a dialog's person search keeps the dialog, focus and results mounted between lookups", async () => {
		const { FormDialog } = await import("@/components/settings/form-dialog");
		const { PersonPicker } = await import("@/components/settings/organization/person-picker");
		await render(
			<FormDialog open title="Give access" onClose={() => {}}>
				<PersonPicker label="Find a person" onSelect={() => {}} />
			</FormDialog>,
		);
		const dialog = document.body.querySelector('[role="dialog"]');
		const input = document.body.querySelector<HTMLInputElement>('input[aria-label="Find a person"]');
		if (!dialog || !input) throw new Error("dialog did not open");
		input.focus();
		await type(input, "a");
		await answer(/\/api\/org\/users\/lookup\?q=a&/, {
			users: [
				{ id: "usr_alice", displayName: "Alice", email: null },
				{ id: "usr_ada", displayName: "Ada", email: null },
			],
			nextCursor: null,
		});
		const list = document.body.querySelector('[role="listbox"]');
		expect(list?.textContent).toContain("Ada");
		for (const [value, users] of [
			["al", [{ id: "usr_alice", displayName: "Alice", email: null }]],
			["ali", [{ id: "usr_alice", displayName: "Alice", email: null }]],
		] as const) {
			await type(input, value);
			expect(pending.some((request) => request.path.includes(`q=${value}&`))).toBe(true);
			expect(loading()).toBeNull();
			expect(document.body.querySelector('[role="listbox"]') === list).toBe(true);
			expect(document.body.querySelector('[role="dialog"]') === dialog).toBe(true);
			expect(document.activeElement === input).toBe(true);
			await answer(new RegExp(`q=${value}&`), { users, nextCursor: null });
			expect(document.body.querySelector('[role="listbox"]') === list).toBe(true);
			expect(document.activeElement === input).toBe(true);
		}
		expect(list?.textContent).not.toContain("Ada");
		expect(dialog.isConnected).toBe(true);
	});

	test("refreshing a settled panel keeps its open dialog and typed input mounted", async () => {
		const { OrgQuery } = await import("@/components/settings/organization/shared");
		const { FormDialog } = await import("@/components/settings/form-dialog");
		let refresh = () => {};
		function Editor({ names, onRefresh }: { readonly names: readonly string[]; readonly onRefresh: () => void }) {
			const [draft, setDraft] = useState("");
			refresh = onRefresh;
			return (
				<FormDialog open title="Rename team" onClose={() => {}}>
					<input id="draft" value={draft} onChange={(event) => setDraft(event.target.value)} />
					<p>{names.join(", ")}</p>
				</FormDialog>
			);
		}
		await render(
			<OrgQuery<{ names: string[] }> path="/api/org/groups">
				{(data, onRefresh) => <Editor names={data.names} onRefresh={onRefresh} />}
			</OrgQuery>,
		);
		await answer(/^\/api\/org\/groups$/, { names: ["Platform"] });
		const dialog = document.body.querySelector('[role="dialog"]');
		const input = document.body.querySelector<HTMLInputElement>("#draft");
		if (!dialog || !input) throw new Error("dialog did not open");
		await type(input, "Platform team");
		await act(async () => refresh());
		expect(pending.map((request) => request.path)).toEqual(["/api/org/groups"]);
		expect(loading()).toBeNull();
		expect(document.body.querySelector('[role="dialog"]') === dialog).toBe(true);
		expect(document.body.querySelector<HTMLInputElement>("#draft")?.value).toBe("Platform team");
		await answer(/^\/api\/org\/groups$/, { names: ["Platform", "HR"] });
		expect(document.body.querySelector('[role="dialog"]') === dialog).toBe(true);
		expect(document.body.querySelector<HTMLInputElement>("#draft") === input).toBe(true);
		expect(input.value).toBe("Platform team");
		expect(document.body.textContent).toContain("Platform, HR");
	});

	test("refreshing an outer panel re-reads its nested panels in place", async () => {
		const { OrgQuery } = await import("@/components/settings/organization/shared");
		let reload = () => {};
		await render(
			<OrgQuery<{ name: string }> path="/api/org/groups/platform">
				{(group, onRefresh) => {
					reload = onRefresh;
					return (
						<OrgQuery<{ agents: string[] }> path="/api/agents">
							{(data) => (
								<ul id="team-agents">
									{data.agents.map((agent) => (
										<li key={agent}>{`${group.name}: ${agent}`}</li>
									))}
								</ul>
							)}
						</OrgQuery>
					);
				}}
			</OrgQuery>,
		);
		await answer(/platform$/, { name: "Platform" });
		await answer(/^\/api\/agents$/, { agents: ["deploy-agent"] });
		const list = document.body.querySelector("#team-agents");
		expect(list?.textContent).toBe("Platform: deploy-agent");
		await act(async () => reload());
		await answer(/platform$/, { name: "Platform" });
		expect(pending.map((request) => request.path)).toEqual(["/api/agents"]);
		expect(loading()).toBeNull();
		expect(document.body.querySelector("#team-agents") === list).toBe(true);
		await answer(/^\/api\/agents$/, { agents: ["deploy-agent", "owner-agent"] });
		expect(document.body.querySelector("#team-agents") === list).toBe(true);
		expect(list?.textContent).toBe("Platform: deploy-agentPlatform: owner-agent");
	});

	test("retrying a failed panel shows loading instead of the stale failure", async () => {
		let retry = () => {};
		const { usePanelQuery } = await import("./use-panel-query");
		const { Panel } = await import("@/components/shell/panel");
		function Probe() {
			const { result, refresh } = usePanelQuery<{ name: string }>("/api/org/settings");
			retry = refresh;
			return <Panel result={result}>{(data) => <p>{data.name}</p>}</Panel>;
		}
		await render(<Probe />);
		const failed = pending.splice(0, 1)[0];
		await act(async () => {
			failed?.resolve(null);
			await Bun.sleep(5);
		});
		expect(loading()).toBeNull();
		await act(async () => retry());
		expect(loading()).not.toBeNull();
		await answer(/settings$/, { name: "Acme" });
		expect(document.body.textContent).toContain("Acme");
	});

	test("a different resource never shows the previous resource's data", async () => {
		const { usePanelQuery } = await import("./use-panel-query");
		const { Panel } = await import("@/components/shell/panel");
		function Probe({ path }: { readonly path: string }) {
			const { result } = usePanelQuery<{ name: string }>(path);
			return <Panel result={result}>{(data) => <p>{data.name}</p>}</Panel>;
		}
		await render(<Probe path="/api/org/groups/platform" />);
		await answer(/platform$/, { name: "Platform" });
		expect(document.body.textContent).toContain("Platform");
		await mounted?.render(<Probe path="/api/org/groups/hr" />);
		expect(document.body.textContent).not.toContain("Platform");
		expect(loading()).not.toBeNull();
		await answer(/hr$/, { name: "HR" });
		expect(document.body.textContent).toContain("HR");
	});

	test("switching agents clears agent-scoped panels until the new agent's read settles", async () => {
		signedIn = true;
		const session = await import("./session");
		const { selectAgent } = await import("./agent-context");
		await session.startSession();
		await session.refreshSession();
		expect(session.currentSession().kind).toBe("signed-in");
		const { OrgQuery } = await import("@/components/settings/organization/shared");
		await render(
			<OrgQuery<{ content: string }> path="/api/memories?limit=1">{(data) => <p>{data.content}</p>}</OrgQuery>,
		);
		await answer(/agentId=agent-a/, { content: "agent A memory" });
		expect(document.body.textContent).toContain("agent A memory");
		await act(async () => selectAgent("agent-b"));
		expect(document.body.textContent).not.toContain("agent A memory");
		expect(loading()).not.toBeNull();
		await answer(/agentId=agent-b/, { content: "agent B memory" });
		expect(document.body.textContent).toContain("agent B memory");
		signedIn = false;
	});
}
