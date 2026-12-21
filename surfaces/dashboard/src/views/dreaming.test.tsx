import { beforeEach as beforeDashboardFixture } from "bun:test";
import { dashboardQueryCache } from "@/lib/query-cache";
beforeDashboardFixture(() => dashboardQueryCache.clear(false, false));

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { installDashboardDomGlobals } from "@/test/dom-globals";
let createRoot: typeof import("react-dom/client").createRoot;
let DreamsView: typeof import("./dreaming").DreamsView;
let restoreDomGlobals = () => {};
import type { DreamStatus, DreamToolCall } from "@/lib/api";

const DREAM_STATUS = {
	worker: { running: true, active: false, activeAgentId: null },
	scheduler: { status: "deferred", reason: "queue_pressure", checkedAt: "2026-08-10T14:14:11.000Z" },
	state: {
		consecutiveFailures: 0,
		lastFailureAt: null,
		lastPassAt: "2026-08-10T14:14:11.000Z",
		evidenceCursor: null,
		lastPassId: "pass-1",
		lastPassMode: "content",
	},
	episodicTokensPending: 0,
	config: {
		tokenThreshold: 1000,
		backfillOnFirstRun: false,
		maxInputTokens: 1000,
		maxOutputTokens: 1000,
		timeout: 30,
	},
	passes: [
		{
			id: "pass-1",
			mode: "content",
			status: "completed",
			startedAt: "2026-08-10T14:00:00.000Z",
			completedAt: "2026-08-10T14:14:11.000Z",
			tokensConsumed: 100,
			tokensInput: 50,
			tokensOutput: 50,
			tokensCacheRead: 0,
			tokensCacheWrite: 0,
			tokensCost: 0,
			inferenceTargets: [
				{
					targetRef: "chatgpt-dreaming/default",
					account: "chatgpt",
					kind: "subscription_session",
					ok: true,
					tokens: 100,
					cost: 0,
				},
				{
					targetRef: "paid/default",
					account: "openai-key",
					kind: "api",
					ok: false,
					running: true as const,
					tokens: 0,
					cost: 0,
				},
			],
			mutationsApplied: 1,
			mutationsSkipped: 0,
			mutationsFailed: 0,
			summary: "# Summary\n\n- A long dreaming summary must remain readable.",
			error: null,
			policyHash: "5be07c19a3d2f640aa",
			policySource: "custom" as const,
		},
	],
	attention: [],
	exclusions: [],
};
const originalFetch = globalThis.fetch;
let fixtureStatus: DreamStatus = DREAM_STATUS;
let fixtureTools: DreamToolCall[] = [
	{
		id: "tool-1",
		passId: "pass-1",
		sequence: 1,
		toolCallId: null,
		toolName: "attention_list",
		input: { kind: "review_due" },
		output: null,
		success: 1,
		latencyMs: 12,
		createdAt: null,
	},
];

beforeAll(async () => {
	const window = new Window();
	restoreDomGlobals = installDashboardDomGlobals(window);
	({ createRoot } = await import("react-dom/client"));
	({ DreamsView } = await import("./dreaming"));
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.endsWith("/api/auth/whoami")) return Response.json({ mode: "local", effectiveAccess: true });
		if (url.endsWith("/api/dream/status")) {
			return new Response(JSON.stringify(fixtureStatus), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		if (url.includes("/api/dream/passes/pass-1/policy")) {
			const policy = { hash: "5be07c19a3d2f640aa", source: "custom", text: "File decisions only." };
			return new Response(JSON.stringify({ agentId: "default", passId: "pass-1", policy }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		if (url.includes("/api/dream/passes/pass-1/tools")) {
			return new Response(JSON.stringify({ agentId: "default", passId: "pass-1", items: fixtureTools }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
});

afterAll(async () => {
	await new Promise((resolve) => setTimeout(resolve, 10));
	globalThis.fetch = originalFetch;
	restoreDomGlobals();
});

describe("dreaming summary layout", () => {
	test("opens the full pass details when a recent pass is clicked", async () => {
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root: Root = createRoot(container);
		try {
			await act(async () => {
				root.render(<DreamsView />);
				await new Promise((resolve) => setTimeout(resolve, 0));
			});

			const summary = container.querySelector(".dreams-summary");
			expect(summary).not.toBeNull();
			expect(summary?.textContent).toContain("A long dreaming summary must remain readable.");
			expect(container.textContent).toContain("Automatic Dreaming deferred: queue pressure");
			expect(container.querySelector(".dream-section")).toBeNull();
			expect(container.querySelector(".dreams-activity")?.textContent).toContain("attention_list");
			const details = container.querySelector<HTMLButtonElement>(".dreams-pass-row");
			expect(details).toBeDefined();
			await act(async () => {
				details?.click();
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			const dialog = document.querySelector('[role="dialog"]');
			expect(dialog?.textContent).toContain("attention_list");
			expect(dialog?.textContent).toContain("Policy — custom 5be07c19");
			expect(dialog?.textContent).toContain("served by chatgpt-dreaming/default (chatgpt subscription_session)");
			expect(dialog?.textContent).toContain("paid/default (openai-key api, interrupted)");
			expect(dialog?.textContent).not.toContain("File decisions only.");
			const show = Array.from(dialog?.querySelectorAll("button") ?? []).find(
				(button) => button.textContent === "show policy",
			);
			await act(async () => {
				show?.click();
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(document.querySelector('[role="dialog"]')?.textContent).toContain("File decisions only.");
		} finally {
			await act(async () => {
				root.unmount();
			});
			container.remove();
		}
	});
	test("shows the last pass failure when no tool calls were recorded", async () => {
		fixtureStatus = {
			...DREAM_STATUS,
			passes: [
				{ ...DREAM_STATUS.passes[0], status: "failed", error: "All routing candidates were blocked.", summary: null },
			],
		};
		fixtureTools = [];
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(<DreamsView />);
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(container.querySelector(".dream-section")).toBeNull();
			const details = Array.from(container.querySelectorAll("button")).find((button) =>
				button.textContent?.includes("Details"),
			);
			await act(async () => {
				details?.click();
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			const dialog = document.querySelector('[role="dialog"]');
			expect(dialog?.textContent).toContain("All routing candidates were blocked.");
			expect(dialog?.textContent).toContain("No tool calls recorded.");
		} finally {
			await act(async () => root.unmount());
			container.remove();
			fixtureStatus = DREAM_STATUS;
		}
	});
});

describe("dream pass timestamps", () => {
	test("reads the daemon's SQLite UTC timestamps, with or without milliseconds, as UTC", async () => {
		const { parseDate } = await import("./dreaming");
		expect(parseDate("2026-10-05 20:41:40.564")?.toISOString()).toBe("2026-10-05T20:41:40.564Z");
		expect(parseDate("2026-10-05 14:21:36")?.toISOString()).toBe("2026-10-05T14:21:36.000Z");
		expect(parseDate("2026-08-10T14:00:00.000Z")?.toISOString()).toBe("2026-08-10T14:00:00.000Z");
		expect(parseDate("not a date")).toBeNull();
	});
});
