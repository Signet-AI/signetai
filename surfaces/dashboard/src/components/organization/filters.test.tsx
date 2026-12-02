import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { installDashboardDomGlobals } from "@/test/dom-globals";
import { FilterSelect, FilterToolbar } from "./filters";
let restore = () => {};
beforeAll(() => {
	restore = installDashboardDomGlobals(new Window());
});
afterAll(() => restore());
test("list filters provide an inline wide toolbar and one compact Filters trigger", () => {
	const element = document.createElement("div");
	element.innerHTML = renderToStaticMarkup(
		<FilterToolbar active={1}>
			<FilterSelect label="Team" value="" onChange={() => {}} options={[{ value: "", label: "All teams" }]} />
		</FilterToolbar>,
	);
	expect(element.querySelector('[role="toolbar"]')?.className).toContain("xl:flex");
	const triggers = [...element.querySelectorAll("button")].filter((button) =>
		button.textContent?.startsWith("Filters"),
	);
	expect(triggers).toHaveLength(1);
	expect(triggers[0]?.className).toContain("home-source-filter");
	expect(element.querySelector(".settings-row")).toBeNull();
	expect(element.querySelector('[aria-label="Team"]')?.className).toContain("home-source-filter");
});
