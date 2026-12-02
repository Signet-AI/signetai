import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { type Root, createRoot } from "react-dom/client";
import { dashboardQueryCache } from "@/lib/query-cache";
import { installDashboardDomGlobals } from "@/test/dom-globals";

const dom = new Window({ url: "http://localhost/#" });
const originalFetch = globalThis.fetch;
let restoreDomGlobals = () => {};
let statusPayload: unknown = {};

beforeAll(() => {
	restoreDomGlobals = installDashboardDomGlobals(dom);
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		if (String(input).endsWith("/api/status")) return Response.json(statusPayload);
		return Response.json({});
	}) as typeof fetch;
});

afterAll(() => {
	globalThis.fetch = originalFetch;
	restoreDomGlobals();
});

async function listenPort(): Promise<string> {
	dashboardQueryCache.clear(false);
	const { NetworkSection } = await import("./network");
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root: Root = createRoot(container);
	try {
		await act(async () => {
			root.render(<NetworkSection sync={<div />} />);
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		for (let attempt = 0; attempt < 20; attempt += 1)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		return container.textContent ?? "";
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
}

test("shows the port the daemon reports it listens on", async () => {
	statusPayload = { port: 3871, bindHost: "127.0.0.1", networkMode: "local" };
	const text = await listenPort();
	expect(text).toContain("3871");
	expect(text).not.toContain("3850");
});

test("never shows the default port when the daemon did not report one", async () => {
	statusPayload = { status: "running" };
	const text = await listenPort();
	expect(text).not.toContain("3850");
	expect(text).toContain("Unavailable");
});
