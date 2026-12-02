import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentContextSelect, contextAgentDisplayName } from "./agent-switcher";

test("organization context presents its display name, never the structural default id", () => {
	expect(contextAgentDisplayName({ name: "default", kind: "organization" }, "Acme")).toBe("Acme");
	expect(contextAgentDisplayName({ name: "Shared knowledge", kind: "organization" }, "Acme")).toBe("Shared knowledge");
	expect(contextAgentDisplayName({ name: "default", kind: "personal" }, "Acme")).toBe("default");
});

test("agent context is a topbar chip that never collapses to a lettered avatar", () => {
	const html = renderToStaticMarkup(
		<AgentContextSelect
			value="default"
			disabled={false}
			groups={[
				{ label: "Organization", agents: [{ id: "default", name: "Acme" }] },
				{ label: "Teams", agents: [] },
				{ label: "Personal", agents: [] },
			]}
			onValueChange={() => {}}
		/>,
	);
	expect(html).toContain('data-slot="select-trigger"');
	expect(html).toContain("sig-topbar-chip");
	expect(html).toContain('aria-label="Agent context"');
	expect(html).not.toContain("(default)");
	expect(html).toContain('title="Acme"');
	expect(html).not.toContain(">A</span>");
	expect(html).toContain('data-slot="select-value"');
});
