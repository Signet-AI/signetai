import { afterAll, afterEach, expect, jest, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { ClassificationJob } from "@/lib/organization";
import { installDashboardDomGlobals } from "@/test/dom-globals";

const dom = new Window({ url: "http://localhost/#" });
const restore = installDashboardDomGlobals(dom);
const { createRoot } = await import("react-dom/client");
const { ClassificationJobs } = await import("./classification-jobs");

const HR = { id: "cls_hr", name: "HR", color: null, description: null, archived_at: null };
const job = (id: string, kind: string, status: ClassificationJob["status"], cancelling = false): ClassificationJob => ({
	id,
	kind,
	status,
	progress_json: JSON.stringify({ done: status === "failed", ...(cancelling ? { cancelling } : {}) }),
	error: status === "failed" ? "classification_failed" : null,
	created_at: new Date().toISOString(),
	classification_id: "cls_hr",
	target_kind: "memory",
	target_id: `mem_${id}`,
});

let cleanup = async () => {};
afterEach(async () => {
	jest.useRealTimers();
	await cleanup();
	spyOn(globalThis, "fetch").mockRestore();
});
afterAll(restore);

async function render(
	initial: readonly ClassificationJob[],
	options: {
		readonly seesAll?: boolean;
		readonly canManage?: boolean;
		readonly nextCursor?: string;
		readonly onPost?: (id: string) => { readonly jobs: readonly ClassificationJob[]; readonly error?: string };
	} = {},
) {
	const calls: string[] = [];
	const finished = new Map<string, string>();
	let jobs = initial;
	spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input), "http://localhost");
		calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
		if (init?.method === "POST") {
			const id = url.pathname.split("/").at(-2) ?? "";
			const next = options.onPost?.(id) ?? { jobs };
			for (const item of jobs) if (!next.jobs.some((left) => left.id === item.id)) finished.set(item.id, "cancelled");
			jobs = next.jobs;
			return next.error
				? Response.json({ error: next.error }, { status: 409 })
				: Response.json({ jobId: id, status: "running" }, { status: 202 });
		}
		const id = url.pathname.split("/").at(-1) ?? "";
		if (url.pathname.startsWith("/api/org/jobs/"))
			return Response.json({ id, status: finished.get(id), progress_json: '{"done":true}', error: null });
		return Response.json({
			jobs: url.searchParams.has("cursor") ? [] : jobs,
			nextCursor: url.searchParams.has("cursor") ? null : (options.nextCursor ?? null),
		});
	}) as typeof fetch);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	cleanup = async () => {
		await act(async () => root.unmount());
		host.remove();
		cleanup = async () => {};
	};
	await act(async () =>
		root.render(
			<ClassificationJobs
				classifications={[HR]}
				canManage={options.canManage ?? true}
				seesAll={options.seesAll ?? true}
			/>,
		),
	);
	await act(async () => {
		if (jest.isFakeTimers()) for (let i = 0; i < 20; i++) await Promise.resolve();
		else await Bun.sleep(5);
	});
	const rows = () => [...host.querySelectorAll("li")];
	const click = async (label: string) => {
		const button = [...host.querySelectorAll("button")].find((item) => item.textContent === label);
		if (!button) throw new Error(`Missing ${label}`);
		await act(async () => button.click());
		await act(async () => Bun.sleep(5));
	};
	const external = (next: readonly ClassificationJob[]) => {
		jobs = next;
	};
	const elapse = async (ms: number) => {
		await act(async () => jest.advanceTimersByTime(ms));
		await act(async () => {
			for (let i = 0; i < 20; i++) await Promise.resolve();
		});
	};
	return { host, calls, rows, click, external, elapse };
}

test("each unfinished or failed job shows its state and the one action it allows", async () => {
	const { rows } = await render([
		job("a", "classify", "pending"),
		job("b", "classify", "running"),
		job("c", "classify", "running", true),
		job("d", "classify", "failed"),
		job("e", "unclassify", "failed"),
		job("f", "unclassify", "running"),
		job("g", "classify", "failed", true),
	]);
	expect(
		rows().map((row) => [
			row.querySelector(".settings-item-title")?.textContent,
			row.querySelector(".dashboard-status")?.textContent,
			row.querySelector("button")?.textContent ?? null,
		]),
	).toEqual([
		["Apply HR", "Queued", "Cancel job"],
		["Apply HR", "In progress…", "Cancel job"],
		["Apply HR", "Cancelling…", null],
		["Apply HR", "Failed", "Cancel job"],
		["Remove HR", "Failed", "Retry job"],
		["Remove HR", "In progress…", null],
		["Apply HR", "Failed", "Retry job"],
	]);
});

test("a failed job says what happened and what its button does before the code", async () => {
	const { rows } = await render([job("a", "unclassify", "failed"), job("b", "classify", "failed")]);
	expect(rows()[0]?.textContent).toContain(
		"The classification was not fully removed, so access is still limited. Retry job continues the removal.",
	);
	expect(rows()[1]?.textContent).toContain("was not fully applied, and access stays limited. Cancel job undoes it.");
	expect([...(rows()[0]?.querySelectorAll(".font-mono") ?? [])].at(-1)?.textContent).toBe("classification_failed");
});

test("retrying a failed job uses the job API and shows it running again", async () => {
	const view = await render([job("a", "unclassify", "failed")], {
		onPost: () => ({ jobs: [job("a", "unclassify", "running")] }),
	});
	await view.click("Retry job");
	expect(view.calls).toContain("POST /api/classifications/jobs/a/cancel");
	expect(view.rows()[0]?.querySelector(".dashboard-status")?.textContent).toBe("In progress…");
	expect(view.rows()[0]?.querySelector("button")).toBeNull();
	expect(view.host.textContent).not.toContain("classification_failed");
});

test("a job that leaves the unfinished list keeps its row with the final state", async () => {
	const view = await render([job("a", "classify", "running")], { onPost: () => ({ jobs: [] }) });
	await view.click("Cancel job");
	expect(view.rows()).toHaveLength(1);
	expect(view.rows()[0]?.querySelector(".dashboard-status")?.textContent).toBe("Cancelled");
	expect(view.rows()[0]?.querySelector("button")).toBeNull();
});

test("a refused action explains itself on the row", async () => {
	const failed = [job("a", "unclassify", "failed")];
	const view = await render(failed, { onPost: () => ({ jobs: failed, error: "job_not_pending" }) });
	await view.click("Retry job");
	expect(view.rows()[0]?.querySelector('[role="alert"]')?.textContent).toContain("can't be changed right now");
	expect(view.host.textContent).not.toContain("job_not_pending");
});

test("the empty list says whose jobs it covers", async () => {
	const all = await render([]);
	expect(all.host.querySelector(".settings-empty")?.textContent).toBe("No unfinished or failed jobs.");
	expect(all.rows()).toHaveLength(0);
	await cleanup();
	const own = await render([], { seesAll: false });
	expect(own.host.querySelector(".settings-empty")?.textContent).toContain("that you started");
});

test("people who cannot manage classifications get no job buttons", async () => {
	const { rows } = await render([job("a", "classify", "running")], { canManage: false });
	expect(rows()[0]?.querySelector("button")).toBeNull();
});

test("older jobs are reachable by page", async () => {
	const view = await render([job("a", "unclassify", "failed")], { nextCursor: "older" });
	await view.click("Next page");
	expect(view.calls.at(-1)).toBe("GET /api/classifications/jobs?limit=20&cursor=older");
	await view.click("Previous page");
	expect(view.rows()).toHaveLength(1);
});

for (const [shown, initial] of [
	["an empty list", []],
	["a list of failed jobs", [job("a", "unclassify", "failed")]],
] as const)
	test(`${shown} picks up a job that changes elsewhere`, async () => {
		jest.useFakeTimers();
		const view = await render(initial);
		view.external([job("b", "classify", "running")]);
		await view.elapse(15_000);
		expect(view.rows()[0]?.querySelector(".dashboard-status")?.textContent).toBe("In progress…");
	});

test("a hidden tab stops asking and catches up when it is shown", async () => {
	jest.useFakeTimers();
	const visibility = spyOn(document, "visibilityState", "get").mockReturnValue("visible");
	const view = await render([]);
	visibility.mockReturnValue("hidden");
	await act(async () => document.dispatchEvent(new Event("visibilitychange")));
	const asked = view.calls.length;
	view.external([job("b", "classify", "running")]);
	await view.elapse(60_000);
	expect(view.calls).toHaveLength(asked);
	visibility.mockReturnValue("visible");
	await act(async () => document.dispatchEvent(new Event("visibilitychange")));
	await view.elapse(0);
	expect(view.rows()).toHaveLength(1);
	visibility.mockRestore();
});
