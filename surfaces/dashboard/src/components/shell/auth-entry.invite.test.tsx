import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { installDashboardDomGlobals } from "@/test/dom-globals";

if (!process.env.SIGNET_AUTH_ENTRY_INVITE_TEST_CHILD) {
	test("invitation form browser fixture", () => {
		const child = spawnSync(process.execPath, ["test", import.meta.filename], {
			env: { ...process.env, SIGNET_AUTH_ENTRY_INVITE_TEST_CHILD: "1" },
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(child.status, child.stdout + child.stderr).toBe(0);
	}, 35_000);
} else {
	test("a taken username is shown on the username field and clears when the person edits it", async () => {
		const dom = new Window({ url: "http://localhost:3860/auth/invite/invite-token" });
		const restore = installDashboardDomGlobals(dom);
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		for (const key of Object.getOwnPropertyNames(dom))
			if (!(key in globalThis)) Reflect.set(globalThis, key, Reflect.get(dom, key));
		const { act, createElement } = await import("react");
		const { createRoot } = await import("react-dom/client");
		const { InvitationPage } = await import("./auth-entry");
		const savedFetch = globalThis.fetch;
		const accepts: unknown[] = [];
		globalThis.fetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				if (String(input).endsWith("/api/auth/invites/lookup"))
					return Response.json({ organization: { name: "Acme" }, role: "member" });
				accepts.push(JSON.parse(String(init?.body)));
				return Response.json(
					{ error: "That username is taken. Choose another.", reason: "username_taken" },
					{ status: 409 },
				);
			},
			{ preconnect: savedFetch.preconnect },
		);
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const field = (id: string) => {
			const input = host.querySelector(`#${id}`);
			if (!(input instanceof HTMLInputElement)) throw new Error(`missing ${id}`);
			return input;
		};
		const type = async (id: string, value: string) => {
			await act(async () => {
				const input = field(id);
				Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set?.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
		};
		try {
			await act(async () => {
				root.render(createElement(InvitationPage));
				await new Promise((resolve) => setTimeout(resolve, 20));
			});
			expect(host.textContent).toContain("Join Acme");
			await type("auth-username", "bob");
			await type("auth-displayName", "Bob");
			await type("auth-password", "twelve-chars");
			await act(async () => {
				host.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
				await new Promise((resolve) => setTimeout(resolve, 20));
			});
			expect(accepts).toEqual([
				{ token: "invite-token", username: "bob", displayName: "Bob", password: "twelve-chars" },
			]);
			expect(field("auth-username").getAttribute("aria-invalid")).toBe("true");
			expect(field("auth-username").closest("label")?.textContent).toContain("That username is taken. Choose another.");
			expect(host.querySelector('[role="alert"]')).toBeNull();
			await type("auth-username", "bob2");
			expect(field("auth-username").getAttribute("aria-invalid")).toBeNull();
			expect(host.textContent).not.toContain("That username is taken.");
		} finally {
			await act(async () => root.unmount());
			host.remove();
			globalThis.fetch = savedFetch;
			restore();
			dom.close();
		}
	});
}
