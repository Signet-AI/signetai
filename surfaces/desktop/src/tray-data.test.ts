import { afterEach, describe, expect, test } from "bun:test";
import { readTray } from "./tray-data";

const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
});

function daemon(mode: "local" | "team") {
	const seen: { path: string; authorization: string | null }[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			const authorization = request.headers.get("authorization");
			seen.push({ path: url.pathname, authorization });
			if (url.pathname === "/api/auth/methods")
				return Response.json({ mode, organization: { name: "Solo", claimed: true } });
			if (mode === "team" && authorization !== "Bearer desktop-session")
				return Response.json({ error: "missing credential", reason: "missing_credential" }, { status: 401 });
			if (url.pathname === "/api/memories") return Response.json({ memories: [], stats: { total: 7 } });
			if (url.pathname === "/api/diagnostics") return Response.json({ composite: { score: 0.9, status: "healthy" } });
			return Response.json({ provider: "native", model: "nomic", available: true });
		},
	});
	servers.push(server);
	return { url: `http://127.0.0.1:${server.port}`, seen };
}

describe("desktop tray daemon reads", () => {
	test("a claimed instance is read with the desktop session", async () => {
		const target = daemon("team");
		const readings = await readTray(target.url, async () => "desktop-session");
		expect(readings.access.kind).toBe("signed-in");
		expect(readings.memories).toEqual({ memories: [], stats: { total: 7 } });
		const content = target.seen.filter((entry) => entry.path !== "/api/auth/methods");
		expect(content.map((entry) => entry.path).sort()).toEqual([
			"/api/diagnostics",
			"/api/embeddings/status",
			"/api/memories",
		]);
		for (const entry of content) expect(entry.authorization).toBe("Bearer desktop-session");
	});

	test("a claimed instance without a session is never called for content", async () => {
		const target = daemon("team");
		const readings = await readTray(target.url, async () => null);
		expect(readings).toEqual({ access: { kind: "signed-out" }, memories: null, diagnostics: null, embeddings: null });
		expect(target.seen.map((entry) => entry.path)).toEqual(["/api/auth/methods"]);
	});

	test("a local-mode daemon is read without sending a credential", async () => {
		const target = daemon("local");
		const readings = await readTray(target.url, async () => "desktop-session");
		expect(readings.access.kind).toBe("open");
		expect(readings.memories).toEqual({ memories: [], stats: { total: 7 } });
		for (const entry of target.seen) expect(entry.authorization).toBeNull();
	});
});
