import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CONVERT_COMMAND, ConvertToOrganizationSection } from "./organization-convert";

describe("convert to organization settings", () => {
	test("points the local owner at the host command and the revert window", () => {
		const html = renderToStaticMarkup(createElement(ConvertToOrganizationSection));
		expect(html).toContain("Turn this Signet into an organization");
		expect(html).toContain(CONVERT_COMMAND);
		expect(html).toContain("signet org convert --revert");
		expect(html).toContain("private to you");
	});
});
