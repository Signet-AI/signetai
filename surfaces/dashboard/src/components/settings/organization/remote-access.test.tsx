import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { REMOTE_ENABLE_COMMAND, RemoteAccessContent, type RemoteStatus } from "./remote-access";

const render = (result: Parameters<typeof RemoteAccessContent>[0]["result"]) =>
	renderToStaticMarkup(createElement(RemoteAccessContent, { result, refresh: () => {} }));
const ready: RemoteStatus = {
	enabled: false,
	publicUrl: null,
	publicUrlInvalid: false,
	tailscale: { available: true, host: "box.tail.ts.net", funnel: false, handler: "absent", proxy: null },
};

describe("remote access panel", () => {
	test("off: offers tailnet sharing and your own proxy", () => {
		const html = render({ data: ready, error: null });
		expect(html).toContain("Ready on box.tail.ts.net");
		expect(html).toContain("Share over your tailnet");
		expect(html).toContain('aria-label="Public URL"');
	});
	test("a stored public URL that is not valid shows as not set", () => {
		const html = render({ data: { ...ready, publicUrlInvalid: true }, error: null });
		expect(html).toContain("Off: public URL not set (stored value invalid)");
		expect(html).not.toContain("On at");
		expect(html).toContain("Clear the stored public URL");
		expect(html).toMatch(/<button[^>]*>Clear<\/button>/);
		const valid = render({ data: ready, error: null });
		expect(valid).not.toContain("stored value invalid");
		expect(valid).not.toContain("Clear the stored public URL");
	});
	test("on: shows the join command and the turn-off control", () => {
		const html = render({
			data: {
				...ready,
				enabled: true,
				publicUrl: "https://box.tail.ts.net",
				tailscale: { ...ready.tailscale, handler: "signet" } as RemoteStatus["tailscale"],
			},
			error: null,
		});
		expect(html).toContain("On at https://box.tail.ts.net");
		expect(html).toContain("signet setup --join https://box.tail.ts.net");
		expect(html).toContain("Turn off");
	});
	test("refusals are shown as they are", () => {
		const foreign = render({
			data: {
				...ready,
				tailscale: {
					...ready.tailscale,
					handler: "foreign",
					proxy: "http://127.0.0.1:3000",
				} as RemoteStatus["tailscale"],
			},
			error: null,
		});
		expect(foreign).toContain("won&#x27;t replace another app&#x27;s handler");
		expect(foreign).toMatch(/<button[^>]*disabled=""[^>]*>Turn on<\/button>/);
		const funnel = render({
			data: { ...ready, tailscale: { ...ready.tailscale, funnel: true } as RemoteStatus["tailscale"] },
			error: null,
		});
		expect(funnel).toContain("Funnel is on");
		const remote = render({ data: null, error: "host_operation_local_only", status: 403 });
		expect(remote).toContain("on the machine that runs Signet");
		expect(remote).toContain(REMOTE_ENABLE_COMMAND);
	});
});
