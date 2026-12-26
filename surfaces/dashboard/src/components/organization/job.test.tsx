import { afterEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { installDashboardDomGlobals } from "@/test/dom-globals";

const dom = new Window({ url: "http://localhost/#" });
const restore = installDashboardDomGlobals(dom);
const { createRoot } = await import("react-dom/client");
const { TrackedJob } = await import("./job");

afterEach(() => {
	spyOn(globalThis, "fetch").mockRestore();
});

async function render(job: { kind: string; status: string }) {
	const posts: string[] = [];
	let status = job.status;
	spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method === "POST") {
			posts.push(new URL(String(input), "http://localhost").pathname);
			status = "running";
			return Response.json({ jobId: "job_1", status }, { status: 202 });
		}
		const error = status === "failed" ? "classification_failed" : null;
		return Response.json({ id: "job_1", kind: job.kind, status, progress_json: null, error });
	}) as typeof fetch);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(<TrackedJob id="job_1" />));
	await act(async () => Bun.sleep(0));
	const button = () =>
		[...host.querySelectorAll("button")].find((item) => /^(Cancel|Retry) job$/.test(item.textContent ?? ""));
	const text = (selector: string) => host.querySelector(selector)?.textContent ?? "";
	const unmount = async () => {
		await act(async () => root.unmount());
		host.remove();
	};
	return { posts, button, text, unmount };
}

test("a running classification job can be cancelled through the job API", async () => {
	const view = await render({ kind: "classify", status: "running" });
	expect(view.button()?.textContent).toBe("Cancel job");
	await act(async () => view.button()?.click());
	expect(view.posts).toEqual(["/api/classifications/jobs/job_1/cancel"]);
	await view.unmount();
});

test("a failed removal offers a retry and tracks it again", async () => {
	const view = await render({ kind: "unclassify", status: "failed" });
	expect(view.button()?.textContent).toBe("Retry job");
	expect(view.text('[role="alert"]')).toBe(
		"The classification was not fully removed, so access is still limited. Retry job continues the removal.",
	);
	expect(view.text(".font-mono")).toBe("Job reference: job_1 · classification_failed");
	await act(async () => view.button()?.click());
	await act(async () => Bun.sleep(0));
	expect(view.posts).toEqual(["/api/classifications/jobs/job_1/cancel"]);
	expect(view.button()).toBeUndefined();
	await view.unmount();
});

test("other organization jobs have no classification controls", async () => {
	const view = await render({ kind: "purge-user", status: "running" });
	expect(view.button()).toBeUndefined();
	await view.unmount();
	restore();
});
