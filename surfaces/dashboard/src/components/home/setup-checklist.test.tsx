import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { installDashboardDomGlobals } from "@/test/dom-globals";
import { SetupChecklist } from "./setup-checklist";

let restore = () => {};
beforeAll(() => {
	restore = installDashboardDomGlobals(new Window());
});
afterAll(() => restore());

test("setup checklist shows progress, deep links each row, and dismisses as a whole", async () => {
	const opened: string[] = [];
	let dismissed = 0;
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<SetupChecklist
					title="Set up Acme"
					items={[
						{
							id: "invite",
							title: "Invite people",
							summary: "Send links.",
							done: true,
							onOpen: () => opened.push("invite"),
						},
						{
							id: "sso",
							title: "Turn on single sign-on",
							summary: "Use your IdP.",
							done: false,
							onOpen: () => opened.push("sso"),
						},
					]}
					onDismiss={() => dismissed++}
				/>,
			),
		);
		expect(host.querySelector("#home-checklist-title")?.textContent).toBe("Set up Acme");
		expect(host.textContent).toContain("1 of 2 done");
		expect(Array.from(host.querySelectorAll("li"), (row) => row.getAttribute("data-done"))).toEqual(["true", "false"]);
		const sso = host.querySelector<HTMLButtonElement>('[aria-label="Open Turn on single sign-on"]');
		expect(sso?.className).toContain("dashboard-section-action");
		await act(async () => sso?.click());
		expect(opened).toEqual(["sso"]);
		const dismiss = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Dismiss");
		await act(async () => dismiss?.click());
		expect(dismissed).toBe(1);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

test("an empty checklist renders nothing", () => {
	const host = document.createElement("div");
	const root = createRoot(host);
	act(() => root.render(<SetupChecklist title="Set up Acme" items={[]} />));
	expect(host.innerHTML).toBe("");
	act(() => root.unmount());
});
