import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DisplayNameInput, UsernameInput } from "./auth-card";

describe("username fields", () => {
	test("explain what a username is and flag a typed name that breaks the rule", () => {
		const valid = renderToStaticMarkup(
			createElement(UsernameInput, { id: "u", value: "nicholai", onChange: () => {} }),
		);
		expect(valid).toContain(">Username<");
		expect(valid).toContain("What you&#x27;ll type to sign in. Lowercase letters, numbers, dots or dashes.");
		const typed = renderToStaticMarkup(
			createElement(UsernameInput, { id: "u", value: "Nicholai V", onChange: () => {} }),
		);
		expect(typed).toContain("Use lowercase letters only.");
		expect(typed).toContain('aria-invalid="true"');
		const signIn = renderToStaticMarkup(
			createElement(UsernameInput, { id: "u", value: "Nicholai V", validate: false, onChange: () => {} }),
		);
		expect(signIn).not.toContain("Use lowercase letters only.");
		const display = renderToStaticMarkup(
			createElement(DisplayNameInput, { id: "d", value: "Nicholai V", onChange: () => {} }),
		);
		expect(display).toContain(">Display name<");
		expect(display).toContain("How your name appears to other people.");
	});
});
