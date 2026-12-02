import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { repo, type OrgDaemon } from "./daemon";
import { device } from "./fixture";
import { browser, type Credential, id, record, request, success, text } from "./http";

export async function trustLoopbackProxies(daemon: OrgDaemon): Promise<void> {
	const path = join(daemon.workspace, "agent.yaml");
	await writeFile(
		path,
		(await readFile(path, "utf8")).replace("mode: team", "mode: team\n  trustedProxies: [127.0.0.1, '::1']"),
	);
}

export async function claimSolo(daemon: OrgDaemon): Promise<{ admin: Credential; bearer: string; userId: string }> {
	const claimed = await request(daemon.origin, "/api/org/claim", {}, "POST", {
		setupToken: await daemon.setupToken(),
		organizationName: "Solo",
		admin: { username: "solo", displayName: "Solo", password: randomBytes(24).toString("base64url") },
	});
	success(claimed, "POST /api/org/claim");
	const admin = browser(claimed);
	const session = await device(daemon, admin, "main");
	return { admin, bearer: text(session.credential.bearer), userId: id(record(claimed.body).user) };
}

export interface TlsProxy {
	readonly origin: string;
	readonly cert: string;
	readonly requests: string[];
	stop(): void;
}

export async function tlsProxy(daemon: OrgDaemon, name = "serve"): Promise<TlsProxy> {
	const cert = join(daemon.root, `${name}-cert.pem`);
	const key = join(daemon.root, `${name}-key.pem`);
	const generate = Bun.spawn(
		[
			"openssl",
			"req",
			"-x509",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:prime256v1",
			"-nodes",
			"-keyout",
			key,
			"-out",
			cert,
			"-days",
			"1",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=DNS:localhost,IP:127.0.0.1",
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const [, failure] = await Promise.all([new Response(generate.stdout).text(), new Response(generate.stderr).text()]);
	assert.equal(await generate.exited, 0, `TLS fixture certificate generation failed: ${failure}`);
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		tls: { cert: Bun.file(cert), key: Bun.file(key) },
		async fetch(request) {
			const url = new URL(request.url);
			requests.push(`${request.method} ${url.pathname}`);
			const headers = new Headers(request.headers);
			headers.delete("host");
			headers.set("x-forwarded-for", "100.100.7.8");
			headers.set("x-forwarded-proto", "https");
			headers.set("x-forwarded-host", url.host);
			headers.set("tailscale-user-login", "intruder@example.com");
			headers.set("tailscale-user-name", "Intruder");
			const bodyless = request.method === "GET" || request.method === "HEAD";
			return fetch(`${daemon.origin}${url.pathname}${url.search}`, {
				method: request.method,
				headers,
				body: bodyless ? undefined : await request.arrayBuffer(),
				redirect: "manual",
			});
		},
	});
	return { origin: `https://127.0.0.1:${server.port}`, cert, requests, stop: () => server.stop(true) };
}

export async function secureRequest(
	origin: string,
	path: string,
	bearer?: string,
	method = "GET",
	body?: object,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const headers = new Headers({ accept: "application/json" });
	if (bearer) headers.set("authorization", `Bearer ${bearer}`);
	if (body) headers.set("content-type", "application/json");
	const response = await fetch(`${origin}${path}`, {
		method,
		headers,
		body: body ? JSON.stringify(body) : undefined,
		tls: { rejectUnauthorized: false },
	});
	const text = await response.text();
	return { status: response.status, body: text ? record(JSON.parse(text)) : {} };
}

export const cliEntry = join(repo, "surfaces/cli/src/cli.ts");
