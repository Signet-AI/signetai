import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { installDashboardDomGlobals } from "./dom-globals";

test("a dialog imported before the test DOM exists still opens", async () => {
	const dom = new Window();
	const restore = installDashboardDomGlobals(dom);
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				<Dialog open>
					<DialogContent>
						<DialogTitle>Opened</DialogTitle>
						<DialogDescription>Mounted through the portal</DialogDescription>
					</DialogContent>
				</Dialog>,
			);
		});
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Opened");
	} finally {
		await act(async () => {
			root.unmount();
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		restore();
		dom.close();
	}
});
