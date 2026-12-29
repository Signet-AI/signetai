import { spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ComponentProps, type ReactNode, useState } from "react";
import { installDashboardDomGlobals } from "@/test/dom-globals";

if (!process.env.SIGNET_SETTINGS_ORG_TEST_CHILD) {
	test("organization settings browser fixture", () => {
		const child = spawnSync(process.execPath, ["test", import.meta.filename], {
			env: { ...process.env, SIGNET_SETTINGS_ORG_TEST_CHILD: "1", TZ: "UTC" },
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(child.status, child.stdout + child.stderr).toBe(0);
	}, 35_000);
} else {
	const dom = new Window({ url: "http://localhost/" });
	const originalFetch = globalThis.fetch;
	const posts: FormData[] = [];
	const writes: { path: string; method: string; body: unknown }[] = [];
	const authorizeUrl = (origin: string) =>
		`https://idp.example/authorize?redirect_uri=${encodeURIComponent(`${origin}/api/auth/sso/callback`)}`;
	let createRoot: typeof import("react-dom/client").createRoot;
	let mounted: { unmount: () => void; element: HTMLElement } | null = null;
	let restore = () => {};
	beforeAll(async () => {
		restore = installDashboardDomGlobals(dom);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		for (const key of Object.getOwnPropertyNames(dom))
			if (!(key in globalThis)) Reflect.set(globalThis, key, Reflect.get(dom, key));
		({ createRoot } = await import("react-dom/client"));
		globalThis.fetch = async (input, init) => {
			const path = String(input);
			if (path === "/api/auth/whoami") return Response.json({ mode: "local", effectiveAccess: true });
			if (path === "/api/classifications") return Response.json([]);
			if (init?.method && init.method !== "GET" && typeof init.body === "string") {
				writes.push({ path, method: init.method, body: JSON.parse(init.body) });
				if (path === "/api/agents") return Response.json({ agentId: "agent-new" }, { status: 201 });
				if (path === "/api/auth/identity/link")
					return Response.json({
						url: authorizeUrl(init.body.includes("elsewhere") ? "https://signet.example" : "http://localhost"),
					});
				return Response.json({ ok: true });
			}
			if (path.startsWith("/api/agents")) return Response.json({ agents: [] });
			if (path === "/api/org/jobs/job_partial")
				return Response.json({
					id: "job_partial",
					kind: "offboard",
					status: "incomplete",
					progress_json: JSON.stringify({ reason: "hidden_material_remains" }),
					error: null,
				});
			if (path.startsWith("/api/org/keys")) return Response.json({ keys: [] });
			if (path.startsWith("/api/sources/import?")) {
				if (!(init?.body instanceof FormData)) throw new Error("Missing import form");
				posts.push(init.body);
				return Response.json(
					{ imported: 1, failed: 0, files: [{ status: "imported", sourceId: "copied-evidence" }] },
					{ status: 201 },
				);
			}
			throw new Error(`Unexpected request ${path}`);
		};
	});
	afterEach(async () => {
		const current = mounted;
		mounted = null;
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
		mounted = { unmount: () => root.unmount(), element };
		await act(async () => root.render(node));
		return element;
	};
	const page = () => document.body.textContent ?? "";
	const button = (text: string) =>
		[...document.body.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);

	test("shared-agent keys use access presets and stay browser-only on desktop", async () => {
		const { SharedKeyDialog } = await import("./api-keys");
		Object.defineProperty(window, "signetDesktop", { configurable: true, value: { openExternal: async () => {} } });
		await render(<SharedKeyDialog open onClose={() => {}} agents={[]} permissions={["recall", "remember"]} />);
		expect(page()).toContain("Create keys from the browser dashboard or the CLI");
		expect(button("Issue key")).toBeUndefined();
		await act(async () => mounted?.unmount());
		mounted = null;
		Object.defineProperty(window, "signetDesktop", { configurable: true, value: undefined });
		await render(<SharedKeyDialog open onClose={() => {}} agents={[]} permissions={["recall", "remember"]} />);
		expect(button("Issue key")).toBeDefined();
		const options = [...document.body.querySelectorAll("#shared-key-access option")].map(
			(option) => option.textContent,
		);
		expect(options).toEqual(["Read only", "Read and write memories"]);
		expect(document.body.querySelector('input[type="checkbox"]')).toBeNull();
	});

	test("a person links their identity after confirming the password, and sees how it ended", async () => {
		const { SingleSignOnGroup } = await import("./single-sign-on");
		const Group = (props: Omit<ComponentProps<typeof SingleSignOnGroup>, "error" | "onError">) => {
			const [error, setError] = useState<string | null>(null);
			return <SingleSignOnGroup {...props} error={error} onError={setError} />;
		};
		const visited: string[] = [];
		const profile = (status: "unavailable" | "unlinked" | "linked" | "other_provider", canUnlink = false) => ({
			identityProvider: status === "unlinked" ? null : { kind: "oidc", issuer: "https://idp.example" },
			passwordSet: true,
			singleSignOn: { status, canUnlink },
		});
		const show = async (input: ReturnType<typeof profile>, outcome: string | null = null) => {
			if (mounted) await act(async () => mounted?.unmount());
			mounted?.element.remove();
			mounted = null;
			return render(
				<Group
					profile={input}
					outcome={outcome}
					onStart={() => {}}
					onChanged={() => {}}
					navigate={(url) => visited.push(url)}
				/>,
			);
		};
		const submit = async (password: string) => {
			const field = document.body.querySelector<HTMLInputElement>("#identity-password");
			if (!field) throw new Error("Missing password field");
			await act(async () => {
				Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, password);
				field.dispatchEvent(new Event("input", { bubbles: true }));
			});
			await act(async () => field.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
			await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
		};

		await show(profile("unlinked"));
		await act(async () => button("Link…")?.click());
		await submit("elsewhere");
		expect(page()).toContain("Your identity provider returns to https://signet.example.");
		expect(visited).toEqual([]);
		await submit("test password");
		expect(writes.at(-1)).toEqual({
			path: "/api/auth/identity/link",
			method: "POST",
			body: { password: "test password" },
		});
		expect(visited).toEqual([authorizeUrl("http://localhost")]);

		await show(profile("unlinked"), "identity_in_use");
		expect(page()).toContain(
			"belongs to another account, so nothing was linked. Link a different identity. If the other",
		);
		await show(profile("unlinked"), "anything-else");
		expect(page()).toContain("nothing was linked");
		expect(page()).not.toContain("anything-else");
		await show(profile("linked", true), "linked");
		expect(page()).toContain("Your identity is linked");
		expect(button("Unlink…")).toBeDefined();
		await show(profile("linked"));
		expect(button("Unlink…")).toBeUndefined();
		await show(profile("other_provider", true));
		expect(page()).toContain("no longer uses");
		expect((await show(profile("unavailable"))).textContent).toBe("");
		expect((await show({ ...profile("linked"), passwordSet: false })).textContent).toBe("");
	});

	test("an empty team directory explains the team-owner path", async () => {
		const { TeamDirectory } = await import("./teams");
		const element = await render(<TeamDirectory groups={[]} onSelect={() => {}} />);
		expect(element.textContent).toContain("Create a team, add members, then create a team agent");
		expect(element.textContent).toContain("organization administrator");
		expect(element.querySelector("table")).toBeNull();
	});

	test("a populated team directory is one row per team that opens the team", async () => {
		const { TeamDirectory } = await import("./teams");
		const opened: string[] = [];
		const element = await render(
			<TeamDirectory
				groups={[{ id: "eng", name: "Engineering", description: "Product development", managed_by: "signet" }]}
				onSelect={(id) => opened.push(id)}
			/>,
		);
		expect(element.textContent).toContain("Engineering");
		expect(element.textContent).not.toContain("Create a team, add members");
		await act(async () => element.querySelector<HTMLButtonElement>('button[aria-label="Open Engineering"]')?.click());
		expect(opened).toEqual(["eng"]);
	});

	test("team owners can create a team agent and only administrators rename or delete the team", async () => {
		const { TeamContent } = await import("./teams");
		const { ViewProvider } = await import("@/lib/view-context");
		const group = { id: "eng", name: "Engineering", description: null, managed_by: "signet" as const, members: [] };
		const view = (canManage: boolean) => (
			<ViewProvider>
				<TeamContent
					group={group}
					agents={[]}
					classifications={[]}
					canManage={canManage}
					admin={false}
					permissions={["remember", "recall"]}
					refresh={() => {}}
				/>
			</ViewProvider>
		);
		await render(view(true));
		expect(button("Create team agent")).toBeDefined();
		await act(async () => button("Create team agent")?.click());
		expect(document.body.querySelector("#team-agent-name")).not.toBeNull();
		await act(async () => mounted?.unmount());
		mounted = null;
		await render(view(false));
		expect(button("Create team agent")).toBeUndefined();
		expect(document.body.querySelector('button[aria-label="More actions for Engineering"]')).toBeNull();
		await act(async () => mounted?.unmount());
		mounted = null;
		await render(
			<ViewProvider>
				<TeamContent
					group={group}
					agents={[]}
					classifications={[]}
					canManage
					admin
					permissions={["admin"]}
					refresh={() => {}}
				/>
			</ViewProvider>,
		);
		expect(document.body.querySelector('button[aria-label="More actions for Engineering"]')).not.toBeNull();
	});

	test("Everyone lists every active person and cannot be renamed, deleted or edited by hand", async () => {
		const { TeamContent, TeamDirectory } = await import("./teams");
		const { ViewProvider } = await import("@/lib/view-context");
		const everyone = {
			id: "everyone",
			name: "Everyone",
			description: null,
			managed_by: "signet" as const,
			builtIn: "everyone" as const,
			members: [
				{ id: "usr_a", username: "ann", display_name: "Ann", role: "member" as const, managed_by: "signet" },
				{ id: "usr_b", username: "ben", display_name: "Ben", role: "member" as const, managed_by: "signet" },
			],
		};
		await render(
			<ViewProvider>
				<TeamContent
					group={everyone}
					agents={[
						{
							id: "agent-support",
							name: "Support bot",
							kind: "team",
							ownerUserId: null,
							ownerGroupId: "everyone",
							archivedAt: null,
							canActAs: true,
						},
					]}
					classifications={[]}
					canManage
					admin
					permissions={["admin"]}
					refresh={() => {}}
				/>
			</ViewProvider>,
		);
		expect(page()).toContain("Every active person is in Everyone");
		expect(page()).not.toContain("Everyone in Everyone");
		expect(page()).toContain("Members · 2");
		expect(button("Create team agent")).toBeDefined();
		expect(button("Add member")).toBeUndefined();
		expect(button("Remove")).toBeUndefined();
		expect(document.body.querySelector('button[aria-label="More actions for Everyone"]')).toBeNull();
		await act(async () => mounted?.unmount());
		mounted = null;
		const { members: _roster, ...memberView } = everyone;
		await render(
			<ViewProvider>
				<TeamContent
					group={memberView}
					agents={[]}
					classifications={[]}
					canManage={false}
					admin={false}
					permissions={[]}
					refresh={() => {}}
				/>
			</ViewProvider>,
		);
		expect(page()).toContain("Every active person is in Everyone");
		expect(page()).not.toContain("Members ·");
		expect(page()).not.toContain("Ben");
		await act(async () => mounted?.unmount());
		mounted = null;
		await render(<TeamDirectory groups={[everyone]} onSelect={() => {}} />);
		expect(page()).toContain("Every active person");
	});

	test("people rows use one actions menu and never repeat a matching handle", async () => {
		const { UsersContent } = await import("./people");
		for (const email of [null, "bob@example.com"]) {
			const element = await render(
				<UsersContent
					users={[
						{
							id: "usr_bob",
							username: "bob",
							displayName: "bob",
							email,
							role: "member",
							compliance: false,
							status: "active",
						},
					]}
					refresh={() => {}}
				/>,
			);
			expect(element.querySelector('button[aria-label="Actions for bob"]')).not.toBeNull();
			expect(element.querySelector(".settings-item-title")?.textContent).toBe("bob");
			expect(element.querySelector(".settings-item-meta")?.textContent ?? null).toBe(email);
			expect(element.textContent).toContain("Member");
			await act(async () => mounted?.unmount());
			mounted = null;
		}
	});

	test("access explains every agent a person can use in plain language", async () => {
		const { AccessContent } = await import("./oversight");
		const element = await render(
			<AccessContent
				access={{
					user: {
						id: "usr_alice",
						username: "alice",
						displayName: "Alice",
						email: null,
						role: "member",
						compliance: false,
						status: "active",
					},
					role: "member",
					permissions: ["recall"],
					groups: ["grp_eng"],
					actAs: [
						{
							agentId: "agent_eng",
							kind: "team",
							why: "group membership",
							team: { id: "grp_eng", name: "Engineering" },
						},
						{ agentId: "default", kind: "organization", why: "active user" },
						{
							agentId: "agent_support",
							kind: "team",
							why: "group membership",
							team: { id: "everyone", name: "Everyone" },
						},
						{ agentId: "personal", kind: "personal", why: "personal owner" },
						{ agentId: "admin-team", kind: "team", why: "administrator" },
					],
					readableClassifications: [],
				}}
				groups={[{ id: "grp_eng", name: "Engineering", description: null, managed_by: "signet" }]}
				agents={[
					{
						id: "agent_eng",
						name: "Engineering assistant",
						kind: "team",
						ownerUserId: null,
						ownerGroupId: "grp_eng",
						archivedAt: null,
						canActAs: true,
					},
				]}
			/>,
		);
		const text = element.textContent ?? "";
		expect(text).toContain("Engineering assistant");
		expect(text).toContain("Engineering");
		expect(text).toContain("Because they are in Engineering");
		expect(text).toContain("Everyone in the organization can use it");
		expect(text.split("Everyone in the organization can use it").length - 1).toBe(2);
		expect(text).not.toContain("Because they are in Everyone");
		expect(text).toContain("Their personal agent");
		expect(text).toContain("Because they are an administrator");
		expect(text).toContain("Can read");
		expect(text).toContain("No classifications you can see.");
	});

	test("the export download saves a file only when the stream says it is complete", async () => {
		const { ExportGroup } = await import("./operations");
		const row = '{"kind":"memories","id":"memory-1"}\n';
		const complete = '{"kind":"complete","counts":{"memories":1,"session_transcripts":0,"memory_artifacts":0}}\n';
		const requests = globalThis.fetch;
		const saved: Blob[] = [];
		const createObjectURL = spyOn(URL, "createObjectURL").mockImplementation((file) => {
			if (file instanceof Blob) saved.push(file);
			return "blob:export";
		});
		let body = "";
		globalThis.fetch = Object.assign(async () => new Response(body), { preconnect: requests.preconnect });
		try {
			const element = await render(<ExportGroup />);
			for (body of [
				row,
				`${row}{"kind":"error","error":"Export failed","reason":"export_timeout"}\n`,
				`${row}{"kind":"complete",`,
				row + complete.trimEnd(),
				row + row + complete,
				row + complete + row,
			]) {
				await act(async () => button("Download")?.click());
				expect(element.querySelector('[role="alert"]')?.textContent).toContain("nothing was saved");
			}
			expect(saved).toEqual([]);
			body = row + complete;
			await act(async () => button("Download")?.click());
			expect(element.querySelector('[role="alert"]')).toBeNull();
			expect(await saved[0]?.text()).toBe(body);
		} finally {
			globalThis.fetch = requests;
			createObjectURL.mockRestore();
		}
	});

	test("offboarding impact and the role matrix use plain labels and no inputs", async () => {
		const { OffboardingImpact, RolesMatrix } = await import("./people");
		const impact = await render(
			<OffboardingImpact
				plan={{
					userId: "usr_bob",
					mode: "keep",
					transferTo: null,
					counts: { memories: 1000, transcripts: 1, keys: 3, sessions: 4 },
					truncatedCounts: ["memories"],
				}}
			/>,
		);
		for (const label of ["Memories", "Transcripts", "API keys", "Active sessions"])
			expect(impact.textContent).toContain(label);
		expect(impact.textContent).toContain(`${(1000).toLocaleString()}+`);
		expect(impact.textContent).not.toContain("1+");
		expect(impact.textContent).not.toContain("userId");
		await act(async () => mounted?.unmount());
		mounted = null;
		const matrix = await render(<RolesMatrix />);
		expect(matrix.textContent).toContain("Compliance adds");
		expect(matrix.textContent).toContain("Classify");
		expect(matrix.querySelector("input")).toBeNull();
	});

	test("a transfer preview says when the agent list is cut short", async () => {
		const { OwnedAgentsNotice } = await import("./people");
		const agent = { id: "a", name: "A", kind: "personal", transferTo: null };
		const plan = {
			userId: "usr_bob",
			mode: "transfer",
			transferTo: "usr_alice",
			counts: {},
			ownedAgents: [agent],
		} as const;
		const notice = await render(<OwnedAgentsNotice plan={{ ...plan, ownedAgentsTruncated: true }} />);
		expect(notice.textContent).toBe("Only the first 1 agents are listed. All of this person's agents transfer.");
		await act(async () => mounted?.unmount());
		mounted = null;
		expect((await render(<OwnedAgentsNotice plan={plan} />)).textContent).toBe("");
	});

	test("an incomplete purge ends tracking and names what is left", async () => {
		const { TrackedJob } = await import("@/components/organization/job");
		const element = await render(<TrackedJob id="job_partial" />);
		await act(async () => Bun.sleep(20));
		expect(element.querySelector("[role=status]")?.textContent).toBe("Incomplete");
		expect(element.querySelector("[role=alert]")?.textContent).toContain("a classification you are not in");
	});

	test("the server task policy is readable but has no dashboard mutation controls", async () => {
		const { RemoteHostFeaturesContent } = await import("./oversight");
		const element = await render(
			<RemoteHostFeaturesContent
				features={[
					{ name: "git.sync", allowed: true },
					{ name: "plugins.manage", allowed: false },
				]}
			/>,
		);
		const text = element.textContent ?? "";
		expect(text).toContain("git.sync");
		expect(text).toContain("Allowed remotely");
		expect(text).toContain("plugins.manage");
		expect(text).toContain("Server only");
		expect(text).toContain("Only on the machine that runs Signet");
		expect(element.querySelector("input, form, select")).toBeNull();
		expect([...element.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"))).toEqual([
			"Copy command",
		]);
	});

	test("instance health counts stuck and quarantined transcript captures", async () => {
		const { TranscriptCaptureContent } = await import("./oversight");
		const element = await render(<TranscriptCaptureContent capture={{ quarantined: 1, stuckSessions: 3 }} />);
		const text = element.textContent ?? "";
		expect(text).toContain("Stuck sessions");
		expect(text).toContain("3 sessions have turns that weren't captured");
		expect(text).toContain("Quarantined captures");
		expect(text).toContain("1 quarantined");
		expect(element.querySelector("button, input, form, select")).toBeNull();
	});

	test("instance health says plainly when no capture is stuck", async () => {
		const { TranscriptCaptureContent } = await import("./oversight");
		const element = await render(<TranscriptCaptureContent capture={{ quarantined: 0, stuckSessions: 0 }} />);
		const text = element.textContent ?? "";
		expect(text).toContain("No stuck sessions");
		expect(text).not.toContain("weren't captured");
	});

	test("session lengths are human durations and keep an unusual saved value", async () => {
		const { durationOptions, humanDuration, SESSION_DURATIONS } = await import("./security");
		expect(humanDuration(604_800)).toBe("1 week");
		expect(humanDuration(43_200)).toBe("12 hours");
		expect(humanDuration(31_536_000)).toBe("1 year");
		const options = durationOptions(SESSION_DURATIONS, 5400);
		expect(options.find((option) => option.value === "5400")?.label).toBe("90 minutes");
		expect(options.every((option) => !/seconds/.test(option.label))).toBe(true);
	});

	test("personal memory copy previews locally and uploads only the selected evidence", async () => {
		const { PersonalMemoryCopyDialog } = await import("./data");
		await render(<PersonalMemoryCopyDialog agentId="personal-alice" onClose={() => {}} />);
		const input = document.body.querySelector('input[type="file"]');
		expect(input).not.toBeNull();
		const exportText = [
			{ id: "one", agent_id: "local-agent", content: "Share only this", who: "Alice" },
			{ id: "two", agent_id: "local-agent", content: "Never share this" },
		]
			.map((row) => JSON.stringify(row))
			.join("\n");
		Object.defineProperty(input, "files", { configurable: true, value: [new File([exportText], "memories.jsonl")] });
		await act(async () => {
			input?.dispatchEvent(new dom.Event("change", { bubbles: true }));
		});
		await act(async () => {
			await Bun.sleep(10);
		});
		expect(posts).toHaveLength(0);
		const toggle = document.body.querySelector<HTMLButtonElement>('button[role="switch"]');
		expect(toggle).not.toBeNull();
		await act(async () => toggle?.click());
		await act(async () => button("Preview selected copy")?.click());
		expect(posts).toHaveLength(0);
		expect(page()).toContain("Dry run");
		expect(page()).toContain("Share only this");
		await act(async () => button("Copy selected memories")?.click());
		expect(posts).toHaveLength(1);
		const file = posts[0]?.get("files");
		if (!(file instanceof File)) throw new Error("No evidence file");
		const evidence = await file.text();
		expect(evidence).toContain('"who":"Alice"');
		expect(evidence).toContain('"id":"one"');
		expect(evidence).not.toContain("Never share this");
		expect(page()).toContain("Evidence copied");
	});

	const access = (rule: "team" | "everyone", people: number) => ({
		agent: {
			id: rule === "team" ? "agent-pay" : "default",
			name: rule === "team" ? "Payments bot" : "Acme",
			kind: rule === "team" ? ("team" as const) : ("organization" as const),
			archivedAt: null,
			organization: rule === "everyone",
			ownerUserId: null,
			ownerName: null,
			ownerGroupId: rule === "team" ? "grp_platform" : null,
		},
		rule,
		team: rule === "team" ? { id: "grp_platform", name: "Platform", managedBy: "signet" } : null,
		people: Array.from({ length: people }, (_, index) => ({
			userId: `usr_${index}`,
			username: `person${index}`,
			displayName: index === 0 ? "Bob" : `Person ${index}`,
			role: index === 0 ? "readonly" : "member",
			via: rule === "team" ? ("team" as const) : ("organization" as const),
			...(rule === "team" ? { team: { id: "grp_platform", name: "Platform" }, teamRole: "member" } : {}),
			permissions: index === 0 ? ["recall"] : ["remember", "recall", "modify", "forget"],
		})),
		classifications: [],
	});

	test("an agent page answers who can use it, how, and through which team", async () => {
		const { AgentDetailContent } = await import("./agents");
		const { ViewProvider } = await import("@/lib/view-context");
		const element = await render(
			<ViewProvider>
				<AgentDetailContent
					access={access("team", 2)}
					agents={[
						{
							id: "agent-ledger",
							name: "Ledger",
							kind: "team",
							ownerUserId: null,
							ownerGroupId: "grp_platform",
							archivedAt: null,
							canActAs: false,
						},
					]}
					groups={[]}
					refresh={() => {}}
					onBack={() => {}}
				/>
			</ViewProvider>,
		);
		const text = element.textContent ?? "";
		expect(text).toContain("Everyone in Platform can use this agent. Add someone to Platform to give them access.");
		expect(text).toContain("Who can use it · 2");
		expect(text).toContain("Can read");
		expect(text).toContain("Can read and write");
		expect(text).toContain("Through Platform");
		expect(text).toContain("Also uses Ledger");
		expect(text).toContain("Not classified");
		expect(button("Give access")).toBeDefined();
		expect([...element.querySelectorAll("button")].filter((item) => item.textContent === "Remove")).toHaveLength(2);
		await act(async () => mounted?.unmount());
		mounted = null;
		const everyone = await render(
			<ViewProvider>
				<AgentDetailContent
					access={access("everyone", 1)}
					agents={[]}
					groups={[]}
					refresh={() => {}}
					onBack={() => {}}
				/>
			</ViewProvider>,
		);
		expect(everyone.textContent).toContain("can use this agent. It needs no team.");
		expect(button("Give access")).toBeUndefined();
		expect([...everyone.querySelectorAll("button")].some((item) => item.textContent === "Remove")).toBe(false);
		expect(everyone.querySelector('button[aria-label^="More actions"]')).toBeNull();
	});

	test("removing a team owner's access shows the daemon's refusal and keeps them listed", async () => {
		const { AgentDetailContent } = await import("./agents");
		const { ViewProvider } = await import("@/lib/view-context");
		const owned = access("team", 1);
		const people = owned.people.map((person) => ({ ...person, teamRole: "owner" }));
		const refusal =
			"Bob is an owner of Platform. Removing their access would remove an owner; change their role in Platform first";
		const deletes: string[] = [];
		const previous = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			if (init?.method === "DELETE") {
				deletes.push(String(input));
				return Response.json({ error: refusal, reason: "team_owner" }, { status: 409 });
			}
			return previous(input, init);
		};
		try {
			const element = await render(
				<ViewProvider>
					<AgentDetailContent
						access={{ ...owned, people }}
						agents={[]}
						groups={[]}
						refresh={() => {}}
						onBack={() => {}}
					/>
				</ViewProvider>,
			);
			const remove = [...element.querySelectorAll("button")].find((item) => item.textContent === "Remove");
			await act(async () => remove?.click());
			await act(async () => button("Remove access")?.click());
			await act(async () => {
				await Bun.sleep(10);
			});
			expect(deletes).toEqual(["/api/org/agents/agent-pay/access/usr_0"]);
			expect(element.textContent).toContain(refusal);
			expect(element.textContent).toContain("Who can use it · 1");
		} finally {
			globalThis.fetch = previous;
		}
	});

	test("a new team agent can create its team in the same dialog", async () => {
		const { NewAgentDialog } = await import("./agents");
		const created: string[] = [];
		writes.length = 0;
		await render(<NewAgentDialog open groups={[]} onClose={() => {}} onCreated={(id) => created.push(id)} />);
		const field = (id: string) => document.body.querySelector<HTMLInputElement>(`#${id}`);
		expect(field("new-agent-team")?.value).toBe("__new__");
		const type = async (id: string, value: string) => {
			const input = field(id);
			if (!input) throw new Error(`Missing ${id}`);
			await act(async () => {
				Reflect.get(Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value") ?? {}, "set")?.call(
					input,
					value,
				);
				input.dispatchEvent(new dom.Event("input", { bubbles: true }));
			});
		};
		await type("new-agent-name", "Research assistant");
		expect(button("Create agent")?.disabled).toBe(true);
		await type("new-agent-team-name", "Research");
		expect(document.body.querySelector("#new-agent-audience option[value='everyone']")).toBeNull();
		await act(async () => button("Create agent")?.click());
		await act(async () => {
			await Bun.sleep(10);
		});
		expect(writes).toEqual([
			{
				path: "/api/agents",
				method: "POST",
				body: { name: "Research assistant", kind: "team", newTeam: { name: "Research" } },
			},
		]);
		expect(created).toEqual(["agent-new"]);
	});

	test("an administrator creates an agent for everyone as the first choice, and Everyone is not a team choice", async () => {
		const { NewAgentDialog } = await import("./agents");
		const created: string[] = [];
		writes.length = 0;
		await render(
			<NewAgentDialog
				open
				admin
				groups={[
					{ id: "everyone", name: "Everyone", description: null, managed_by: "signet", builtIn: "everyone" },
					{ id: "grp_eng", name: "Engineering", description: null, managed_by: "signet" },
				]}
				onClose={() => {}}
				onCreated={(id) => created.push(id)}
			/>,
		);
		const audience = document.body.querySelector<HTMLSelectElement>("#new-agent-audience");
		expect(audience?.value).toBe("everyone");
		expect([...(audience?.options ?? [])].map((option) => option.value)).toEqual(["everyone", "team", "personal"]);
		expect(page()).toContain("including people who join later");
		const input = document.body.querySelector<HTMLInputElement>("#new-agent-name");
		if (!input) throw new Error("Missing name");
		await act(async () => {
			Reflect.get(Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value") ?? {}, "set")?.call(
				input,
				"Support bot",
			);
			input.dispatchEvent(new dom.Event("input", { bubbles: true }));
		});
		await act(async () => button("Create agent")?.click());
		await act(async () => {
			await Bun.sleep(10);
		});
		expect(writes).toEqual([
			{ path: "/api/agents", method: "POST", body: { name: "Support bot", kind: "team", ownerGroupId: "everyone" } },
		]);
		expect(created).toEqual(["agent-new"]);
		await act(async () => mounted?.unmount());
		mounted = null;
		await render(
			<NewAgentDialog
				open
				admin
				initialTeam="grp_eng"
				groups={[
					{ id: "everyone", name: "Everyone", description: null, managed_by: "signet", builtIn: "everyone" },
					{ id: "grp_eng", name: "Engineering", description: null, managed_by: "signet" },
				]}
				onClose={() => {}}
				onCreated={() => {}}
			/>,
		);
		const teams = document.body.querySelector<HTMLSelectElement>("#new-agent-team");
		expect([...(teams?.options ?? [])].map((option) => option.value)).toEqual(["grp_eng", "__new__"]);
	});

	test("an Everyone agent is shared with every active person and has no per-person access controls", async () => {
		const { AgentDetailContent, whoCanUse } = await import("./agents");
		const { ViewProvider } = await import("@/lib/view-context");
		const shared = access("team", 2);
		const element = await render(
			<ViewProvider>
				<AgentDetailContent
					access={{
						...shared,
						agent: { ...shared.agent, ownerGroupId: "everyone" },
						team: { id: "everyone", name: "Everyone", managedBy: "signet" },
						people: shared.people.map((person) => ({ ...person, team: { id: "everyone", name: "Everyone" } })),
					}}
					agents={[]}
					groups={[]}
					refresh={() => {}}
					onBack={() => {}}
				/>
			</ViewProvider>,
		);
		const text = element.textContent ?? "";
		expect(text).toContain("including people who join later");
		expect(text).toContain("Through Everyone");
		expect(text).toContain("Shared with everyone");
		expect(button("Give access")).toBeUndefined();
		expect([...element.querySelectorAll("button")].some((item) => item.textContent === "Remove")).toBe(false);
		expect(
			whoCanUse(
				{
					id: "agent-support",
					name: "Support bot",
					kind: "team",
					ownerUserId: null,
					ownerGroupId: "everyone",
					archivedAt: null,
					canActAs: true,
				},
				"organization",
				"Acme",
				[],
				[{ id: "everyone", name: "Everyone", description: null, managed_by: "signet", builtIn: "everyone" }],
			),
		).toBe("Everyone in Acme");
	});

	test("people rows open the person when an opener is given", async () => {
		const { UsersContent } = await import("./people");
		const opened: string[] = [];
		const element = await render(
			<UsersContent
				users={[
					{
						id: "usr_bob",
						username: "bob",
						displayName: "Bob",
						email: null,
						role: "member",
						compliance: false,
						status: "active",
					},
				]}
				refresh={() => {}}
				onOpen={(id) => opened.push(id)}
			/>,
		);
		await act(async () => element.querySelector<HTMLButtonElement>('button[aria-label="Open Bob"]')?.click());
		expect(opened).toEqual(["usr_bob"]);
	});
}
