import { afterEach, expect, test } from "bun:test";
import { Command } from "commander";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDefaultBasePath } from "@signet/core";
import { workspaceSocketPath } from "@signet/core/local-endpoint";
import { bindLocalEndpoint } from "../../../../platform/daemon/src/http/server/local-endpoint";
import { createDaemonClient } from "./daemon";
import { cliTarget, registerOrganizationTarget } from "./organization-target";
import { createCliNodeTransport } from "./socket-transport";

afterEach(() => registerOrganizationTarget(new Command()));

test("explicit loopback URLs never fall through to the default private socket", async () => {
	let socketHits = 0;
	const endpoint = await bindLocalEndpoint(workspaceSocketPath(resolveDefaultBasePath()), () => {
		socketHits++;
		return Response.json({ via: "socket" });
	});
	const tcp = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ via: "tcp" }) });
	try {
		for (const source of ["flag", "env", "config"] as const) {
			const program = new Command();
			registerOrganizationTarget(program, {
				env: source === "env" ? { SIGNET_DAEMON_URL: tcp.url.origin } : {},
				configUrl: source === "config" ? tcp.url.origin : undefined,
			});
			program.command("whoami").action(async () => {
				const client = createDaemonClient(1, resolveDefaultBasePath());
				expect(await client.fetchFromDaemon("/api/auth/whoami"), source).toEqual({ via: "tcp" });
				expect(client.transport).toBe("tcp");
				expect(client.localWorkspace).toBe(false);
				const target = cliTarget();
				if (!target) throw new Error("Missing target");
				expect(await createCliNodeTransport(target).get("/api/auth/whoami"), source).toEqual({ via: "tcp" });
			});
			await program.parseAsync([...(source === "flag" ? ["--url", tcp.url.origin] : []), "whoami"], { from: "user" });
		}
		expect(socketHits).toBe(0);
	} finally {
		await endpoint.close();
		await tcp.stop(true);
	}
});

test("--path selects the intended workspace socket for both CLI transports", async () => {
	const root = await mkdtemp(join(tmpdir(), "socket-target-"));
	const tcp = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ via: "wrong-tcp" }) });
	const endpoint = await bindLocalEndpoint(workspaceSocketPath(root), () => Response.json({ workspace: root }));
	try {
		const program = new Command().option("--path <path>");
		registerOrganizationTarget(program, { env: { SIGNET_PORT: String(tcp.port) } });
		program.command("whoami").action(async () => {
			const target = cliTarget();
			if (!target) throw new Error("Missing target");
			const client = createDaemonClient(1);
			expect(await client.fetchFromDaemon("/api/auth/whoami")).toEqual({ workspace: root });
			expect(client.transport).toBe("socket");
			expect(await createCliNodeTransport(target).get("/api/auth/whoami")).toEqual({ workspace: root });
		});
		await program.parseAsync(["--path", root, "whoami"], { from: "user" });
	} finally {
		await endpoint.close();
		await tcp.stop(true);
		await rm(root, { recursive: true, force: true });
	}
});
