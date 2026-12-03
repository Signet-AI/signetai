import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChangePasswordGroup, DiagnosticsGroup, ExportGroup, PASSWORD_RESET_COMMAND } from "./operations";

describe("organization operations in Settings", () => {
	test("password change sits beside the host-only reset command", () => {
		const html = renderToStaticMarkup(createElement(ChangePasswordGroup));
		expect(html).toContain("Current password");
		expect(html).toContain("Change password");
		expect(html).toContain(PASSWORD_RESET_COMMAND);
		expect(html).toContain("private socket");
		expect(html).toContain('aria-label="Copy command"');
		expect(html).toContain("the CLI and desktop app on your devices");
		expect(html).toContain('href="#settings/api-keys"');
	});

	test("diagnostics refuse restart honestly without a verified supervisor", () => {
		const unsupervised = renderToStaticMarkup(
			createElement(DiagnosticsGroup, { capabilities: { restart: false, supervisor: null } }),
		);
		expect(unsupervised).toContain("can&#x27;t restart itself");
		expect(unsupervised).toMatch(/<button[^>]*disabled=""[^>]*>Restart<\/button>/);
		const supervised = renderToStaticMarkup(
			createElement(DiagnosticsGroup, { capabilities: { restart: true, supervisor: { kind: "systemd" } } }),
		);
		expect(supervised).toContain("Asks systemd to restart the daemon.");
		expect(supervised).toContain("Preview only");
	});

	test("export downloads the same stream as signet org export", () => {
		expect(renderToStaticMarkup(createElement(ExportGroup))).toContain('href="/api/org/export?all=1"');
	});
});
