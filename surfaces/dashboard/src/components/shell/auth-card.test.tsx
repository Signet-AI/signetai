import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { installDashboardDomGlobals } from "@/test/dom-globals";
import { DisplayNameInput, UsernameInput } from "./auth-card";

describe("username fields", () => {
	test("explain what a username is and what a display name is", () => {
		const valid = renderToStaticMarkup(
			createElement(UsernameInput, { id: "u", value: "nicholai", onChange: () => {} }),
		);
		expect(valid).toContain(">Username<");
		expect(valid).toContain("What you&#x27;ll type to sign in. Lowercase letters, numbers, dots or dashes.");
		const typed = renderToStaticMarkup(
			createElement(UsernameInput, { id: "u", value: "Nicholai V", onChange: () => {} }),
		);
		expect(typed).not.toContain("Use lowercase letters only.");
		expect(typed).not.toContain("aria-invalid");
		const display = renderToStaticMarkup(
			createElement(DisplayNameInput, { id: "d", value: "Nicholai V", onChange: () => {} }),
		);
		expect(display).toContain(">Display name<");
		expect(display).toContain("How your name appears to other people.");
	});
});

if (!process.env.SIGNET_AUTH_CARD_TEST_CHILD) {
	test("username validation browser fixture", () => {
		const child = spawnSync(process.execPath, ["test", import.meta.filename], {
			env: { ...process.env, SIGNET_AUTH_CARD_TEST_CHILD: "1" },
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(child.status, child.stdout + child.stderr).toBe(0);
	}, 35_000);
} else {
	const dom = new Window({ url: "http://localhost/" });
	let createRoot: typeof import("react-dom/client").createRoot;
	let restore = () => {};
	beforeAll(async () => {
		restore = installDashboardDomGlobals(dom);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		for (const key of Object.getOwnPropertyNames(dom))
			if (!(key in globalThis)) Reflect.set(globalThis, key, Reflect.get(dom, key));
		({ createRoot } = await import("react-dom/client"));
	});
	afterAll(() => {
		restore();
		dom.close();
	});

	function Form({ validate }: { readonly validate: boolean }) {
		const [value, setValue] = useState("");
		return createElement(
			"form",
			{ onSubmit: (event: { preventDefault: () => void }) => event.preventDefault() },
			createElement(UsernameInput, { id: "u", value, validate, onChange: (event) => setValue(event.target.value) }),
			createElement("button", { type: "submit" }, "Go"),
		);
	}

	async function mount(validate = true) {
		const element = document.createElement("div");
		document.body.append(element);
		const root = createRoot(element);
		await act(async () => root.render(createElement(Form, { validate })));
		const input = element.querySelector("#u");
		if (!(input instanceof HTMLInputElement)) throw new Error("missing username input");
		const text = () => element.textContent ?? "";
		const type = async (value: string) => {
			await act(async () => {
				Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set?.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
		};
		const blur = async () => {
			await act(async () => {
				input.focus();
				input.blur();
			});
		};
		const submit = async () => {
			await act(async () => {
				input.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			});
		};
		return { input, text, type, blur, submit, unmount: () => act(async () => root.unmount()) };
	}

	test("a username's format error waits until the person leaves the field", async () => {
		const field = await mount();
		await field.type("Nicholai V");
		expect(field.text()).not.toContain("Use lowercase letters only.");
		expect(field.input.getAttribute("aria-invalid")).toBeNull();
		await field.blur();
		expect(field.text()).toContain("Use lowercase letters only.");
		expect(field.input.getAttribute("aria-invalid")).toBe("true");
		await field.unmount();
	});

	test("once shown, the error follows the correction live", async () => {
		const field = await mount();
		await field.type("Nicholai");
		await field.blur();
		expect(field.text()).toContain("Use lowercase letters only.");
		await field.type("nicholai v");
		expect(field.text()).toContain("Usernames can't contain spaces.");
		await field.type("nicholai");
		expect(field.input.getAttribute("aria-invalid")).toBeNull();
		expect(field.text()).toContain("What you'll type to sign in.");
		await field.unmount();
	});

	test("submitting the form shows the error without leaving the field", async () => {
		const field = await mount();
		await field.type("Nicholai");
		expect(field.input.getAttribute("aria-invalid")).toBeNull();
		await field.submit();
		expect(field.text()).toContain("Use lowercase letters only.");
		await field.unmount();
	});

	test("sign-in fields never judge the username format", async () => {
		const field = await mount(false);
		await field.type("Nicholai V");
		await field.blur();
		await field.submit();
		expect(field.text()).not.toContain("Use lowercase letters only.");
		await field.unmount();
	});
}
