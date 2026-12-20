import { Window } from "happy-dom";
import { installDashboardDomGlobals } from "./dom-globals";

const dom = new Window();
const restore = installDashboardDomGlobals(dom);
try {
	await import("react-dom/client");
	await import("radix-ui");
} finally {
	restore();
	dom.close();
}
