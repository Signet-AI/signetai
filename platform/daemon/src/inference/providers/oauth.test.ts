import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { OAuthAuth } from "@earendil-works/pi-ai";
import {
	type DeviceIdFiles,
	createOAuthDeviceIdFile,
	oauthDeviceIdPath,
	resolveOAuthDeviceId,
} from "./oauth-device-id";
import {
	completeOAuthInteraction,
	disconnectOAuthProvider,
	listOAuthProviderMetadata,
	loadOAuthCredentials,
	registerOAuthProviderForTests,
	resetOAuthStateForTests,
	resolveOAuthCredential,
	startOAuthLogin,
	storeOAuthCredentials,
} from "./oauth";
import { invalidateSecretsCache, setSecretKeyringAdapterForTests } from "../../secrets/secrets";

const PROVIDER_ID = "signet-test-oauth-966";
const originalSignetPath = process.env.SIGNET_PATH;
let agentsDir = "";

function provider(overrides: Partial<OAuthAuth> = {}): {
	readonly id: string;
	readonly name: string;
	readonly oauth: OAuthAuth;
} {
	return {
		id: PROVIDER_ID,
		name: "Signet test OAuth",
		oauth: {
			name: "Signet test OAuth",
			async login(interaction) {
				interaction.notify({ type: "auth_url", url: "https://example.test/login", instructions: "Sign in" });
				const answer = await interaction.prompt({ type: "text", message: "Account", placeholder: "name" });
				return { type: "oauth", refresh: `refresh-${answer}`, access: "access-login", expires: Date.now() + 60_000 };
			},
			async refresh(credentials) {
				return { ...credentials, access: "access-refreshed", expires: Date.now() + 60_000 };
			},
			async toAuth(credentials) {
				return { apiKey: credentials.access };
			},
			...overrides,
		},
	};
}

async function readUntil(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	predicate: (text: string) => boolean,
): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	while (!predicate(text)) {
		const next = await reader.read();
		if (next.done) break;
		text += decoder.decode(next.value, { stream: true });
	}
	return text;
}

describe("inference OAuth", () => {
	beforeEach(() => {
		agentsDir = mkdtempSync(`${tmpdir()}/signet-oauth-`);
		mkdirSync(agentsDir, { recursive: true });
		process.env.SIGNET_PATH = agentsDir;
		registerOAuthProviderForTests(provider());
		let key: string | undefined;
		setSecretKeyringAdapterForTests({
			platform: "darwin",
			service: "test",
			account: "test",
			async get() {
				return key ? { state: "found", value: key } : { state: "missing" };
			},
			async set(value) {
				key = value;
				return { state: "found", value };
			},
		});
	});

	afterEach(() => {
		setSecretKeyringAdapterForTests(null);
		resetOAuthStateForTests();
		invalidateSecretsCache();
		if (originalSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		else process.env.SIGNET_PATH = originalSignetPath;
		rmSync(agentsDir, { recursive: true, force: true });
	});

	test("only explicit login completion can authorize a locked keyring", async () => {
		const key = Buffer.alloc(32, 9).toString("base64");
		let locked = false;
		const allowed: boolean[] = [];
		setSecretKeyringAdapterForTests({
			platform: "darwin",
			service: "test",
			account: "test",
			async get(options) {
				allowed.push(options?.allowInteraction === true);
				if (options?.allowInteraction) locked = false;
				return locked && !options?.allowInteraction ? { state: "locked" } : { state: "found", value: key };
			},
			async set() {
				throw Error("Existing key must not be replaced");
			},
		});
		await storeOAuthCredentials(PROVIDER_ID, { refresh: "fixture", access: "fixture", expires: Date.now() + 60_000 });
		locked = true;
		allowed.length = 0;
		await expect(
			storeOAuthCredentials(PROVIDER_ID, { refresh: "fixture", access: "fixture", expires: Date.now() + 60_000 }),
		).rejects.toThrow("locked");
		expect(allowed).toEqual([false]);
		registerOAuthProviderForTests(
			provider({
				async login() {
					return { type: "oauth", refresh: "fixture-login", access: "fixture-login", expires: Date.now() + 60_000 };
				},
			}),
		);
		allowed.length = 0;
		const login = startOAuthLogin(PROVIDER_ID);
		const reader = login.stream.getReader();
		const confirmation = await readUntil(reader, (text) => text.includes("event: select"));
		const event = JSON.parse(
			confirmation
				.split("\n")
				.find((line) => line.startsWith("data: ") && line.includes('"type":"select"'))
				?.slice(6) ?? "{}",
		);
		expect(confirmation).toContain("Always Allow");
		completeOAuthInteraction(login.sessionId, event.responseId, "authorize");
		const text = await readUntil(reader, (text) => text.includes("event: done"));
		expect(text).toContain("event: connected");
		expect(allowed).toEqual([false, true, false]);
	});

	test("streams interactive login events and stores credentials only in the daemon", async () => {
		expect(listOAuthProviderMetadata()).toContainEqual({
			id: PROVIDER_ID,
			name: "Signet test OAuth",
			usesCallbackServer: false,
		});

		const login = startOAuthLogin(PROVIDER_ID);
		const reader = login.stream.getReader();
		const initial = await readUntil(reader, (text) => text.includes('"type":"prompt"'));
		expect(initial).toContain("https://example.test/login");
		const promptData = initial
			.split("\n")
			.find((line) => line.startsWith("data: ") && line.includes('"type":"prompt"'));
		expect(promptData).toBeDefined();
		if (!promptData) throw new Error("prompt event missing");
		const prompt = JSON.parse(promptData.slice(6)) as { responseId: string };

		completeOAuthInteraction(login.sessionId, prompt.responseId, "avery");
		const completed = await readUntil(reader, (text) => text.includes('"type":"done"'));
		expect(completed).toContain('"type":"connected"');
		expect(await loadOAuthCredentials(PROVIDER_ID)).toMatchObject({
			refresh: "refresh-avery",
			access: "access-login",
		});
		expect(await disconnectOAuthProvider(PROVIDER_ID)).toBe(true);
		expect(await loadOAuthCredentials(PROVIDER_ID)).toBeNull();
	});

	test("aborts an interactive login and removes its pending prompt when the request disconnects", async () => {
		const request = new AbortController();
		const login = startOAuthLogin(PROVIDER_ID, undefined, request.signal);
		const reader = login.stream.getReader();
		const initial = await readUntil(reader, (text) => text.includes('"type":"prompt"'));
		const promptData = initial
			.split("\n")
			.find((line) => line.startsWith("data: ") && line.includes('"type":"prompt"'));
		if (!promptData) throw new Error("prompt event missing");
		const prompt = JSON.parse(promptData.slice(6)) as { responseId: string };

		const nextRead = reader.read();
		request.abort();
		await expect(nextRead).rejects.toMatchObject({ name: "AbortError" });
		expect(() => completeOAuthInteraction(login.sessionId, prompt.responseId, "avery")).toThrow(
			"OAuth login session not found or expired",
		);
	});

	test("refreshes an expired token once and persists the replacement", async () => {
		const refreshToken = mock(async () => ({
			refresh: "refresh-old",
			access: "access-refreshed",
			expires: Date.now() + 60_000,
		}));
		registerOAuthProviderForTests(provider({ refresh: refreshToken }));
		await storeOAuthCredentials(PROVIDER_ID, {
			refresh: "refresh-old",
			access: "access-expired",
			expires: Date.now() - 1,
		});

		const [first, second] = await Promise.all([
			resolveOAuthCredential(PROVIDER_ID),
			resolveOAuthCredential(PROVIDER_ID),
		]);

		expect(refreshToken).toHaveBeenCalledTimes(1);
		expect(first?.apiKey).toBe("access-refreshed");
		expect(second?.apiKey).toBe("access-refreshed");
		expect((await loadOAuthCredentials(PROVIDER_ID))?.access).toBe("access-refreshed");
	});

	test("treats a rejected token refresh as an unavailable credential", async () => {
		const refreshToken = mock(async () => {
			throw new Error("revoked refresh token");
		});
		registerOAuthProviderForTests(provider({ refresh: refreshToken }));
		await storeOAuthCredentials(PROVIDER_ID, {
			refresh: "refresh-revoked",
			access: "access-expired",
			expires: Date.now() - 1,
		});

		expect(await resolveOAuthCredential(PROVIDER_ID)).toBeNull();
		expect(refreshToken).toHaveBeenCalledTimes(1);
		expect((await loadOAuthCredentials(PROVIDER_ID))?.access).toBe("access-expired");
	});

	test("gives login flows a stable device id per workspace", async () => {
		const seen: string[] = [];
		registerOAuthProviderForTests(
			provider({
				async login(_interaction, options) {
					const deviceId = options?.getDeviceId?.();
					if (!deviceId || !/^[0-9a-f-]{36}$/i.test(deviceId)) {
						throw new Error("Sign in with ChatGPT requires a device ID (UUID) for this installation");
					}
					seen.push(deviceId);
					return { type: "oauth", refresh: "refresh", access: "access", expires: Date.now() + 60_000 };
				},
			}),
		);
		const login = async (): Promise<string> => {
			const reader = startOAuthLogin(PROVIDER_ID).stream.getReader();
			return readUntil(reader, (text) => text.includes("event: done"));
		};

		const first = await login();
		expect(first).not.toContain("device ID");
		expect(first).toContain("event: connected");
		resetOAuthStateForTests();
		registerOAuthProviderForTests(
			provider({
				async login(_interaction, options) {
					seen.push(options?.getDeviceId?.() ?? "missing");
					return { type: "oauth", refresh: "refresh", access: "access", expires: Date.now() + 60_000 };
				},
			}),
		);
		expect(await login()).toContain("event: connected");
		const otherDir = mkdtempSync(`${tmpdir()}/signet-oauth-other-`);
		try {
			process.env.SIGNET_PATH = otherDir;
			expect(await login()).toContain("event: connected");
		} finally {
			process.env.SIGNET_PATH = agentsDir;
			rmSync(otherDir, { recursive: true, force: true });
		}

		expect(seen).toHaveLength(3);
		expect(seen[1]).toBe(seen[0]);
		expect(seen[2]).not.toBe(seen[0]);
		expect(seen[2]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
	});

	test("rejects invalid provider ids before touching secret storage", async () => {
		await expect(loadOAuthCredentials("../../escape")).rejects.toThrow("Invalid OAuth provider id");
		expect(() => startOAuthLogin("missing-provider")).toThrow("Unknown OAuth provider");
	});

	test("accepts only selection values offered by the OAuth provider", async () => {
		registerOAuthProviderForTests(
			provider({
				async login(interaction) {
					const selected = await interaction.prompt({
						type: "select",
						message: "Choose a flow",
						options: [{ id: "device_code", label: "Device code" }],
					});
					return { type: "oauth", refresh: "refresh", access: selected, expires: Date.now() + 60_000 };
				},
			}),
		);
		const login = startOAuthLogin(PROVIDER_ID);
		const reader = login.stream.getReader();
		const initial = await readUntil(reader, (text) => text.includes('"type":"select"'));
		const selectData = initial
			.split("\n")
			.find((line) => line.startsWith("data: ") && line.includes('"type":"select"'));
		if (!selectData) throw new Error("select event missing");
		const select = JSON.parse(selectData.slice(6)) as { responseId: string };

		expect(() => completeOAuthInteraction(login.sessionId, select.responseId, "browser")).toThrow(
			"not one of the offered options",
		);
		completeOAuthInteraction(login.sessionId, select.responseId, "device_code");
		await readUntil(reader, (text) => text.includes('"type":"done"'));
	});
});

describe("OAuth device id file boundary", () => {
	const UUID = "11111111-2222-4333-8444-555555555555";
	let root = "";
	let workspace = "";
	let victim = "";

	beforeEach(() => {
		root = mkdtempSync(`${tmpdir()}/signet-device-id-`);
		workspace = join(root, "workspace");
		victim = join(root, "victim");
		mkdirSync(workspace, { recursive: true });
		mkdirSync(victim, { recursive: true });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("refuses a device id file that is a symlink and leaves its target alone", async () => {
		const path = oauthDeviceIdPath(workspace);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const target = join(victim, "id");
		writeFileSync(target, `${UUID}\n`, { mode: 0o600 });
		symlinkSync(target, path);
		await expect(resolveOAuthDeviceId(workspace)).rejects.toThrow("is unsafe");
		expect(readFileSync(target, "utf8")).toBe(`${UUID}\n`);
		expect(lstatSync(path).isSymbolicLink()).toBe(true);
	});

	test("refuses a dangling device id symlink instead of creating through it", async () => {
		const path = oauthDeviceIdPath(workspace);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const target = join(victim, "planted");
		symlinkSync(target, path);
		await expect(resolveOAuthDeviceId(workspace)).rejects.toThrow();
		expect(existsSync(target)).toBe(false);
	});

	test("refuses a symlinked runtime directory and writes nothing into its target", async () => {
		const path = oauthDeviceIdPath(workspace);
		symlinkSync(victim, dirname(path));
		await expect(resolveOAuthDeviceId(workspace)).rejects.toThrow();
		expect(readdirSync(victim)).toEqual([]);
	});

	test("refuses a device id file other users can read, without regenerating it", async () => {
		const path = oauthDeviceIdPath(workspace);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, `${UUID}\n`, { mode: 0o644 });
		chmodSync(path, 0o644);
		await expect(resolveOAuthDeviceId(workspace)).rejects.toThrow("is unsafe");
		expect(readFileSync(path, "utf8")).toBe(`${UUID}\n`);
	});

	test("resolves the device id for a workspace selected through a symlink", async () => {
		const selected = join(root, "selected-workspace");
		symlinkSync(workspace, selected);
		const viaLink = await resolveOAuthDeviceId(selected);
		expect(viaLink).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(await resolveOAuthDeviceId(workspace)).toBe(viaLink);
		expect(lstatSync(oauthDeviceIdPath(workspace)).isFile()).toBe(true);
	});

	test("creates the final file exclusively when the filesystem has no hard links", async () => {
		const path = oauthDeviceIdPath(workspace);
		const files: DeviceIdFiles = {
			link: async () => {
				throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
			},
			write: (handle, text) => handle.writeFile(text, "utf8"),
		};
		const id = await createOAuthDeviceIdFile(path, files);
		expect(readFileSync(path, "utf8")).toBe(`${id}\n`);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readdirSync(dirname(path)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
		expect(await createOAuthDeviceIdFile(path, files)).toBe(id);
	});

	test("removes a device id file it created when writing it fails", async () => {
		const path = oauthDeviceIdPath(workspace);
		let writes = 0;
		let full = true;
		const files: DeviceIdFiles = {
			link: async () => {
				throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
			},
			write: async (handle, text) => {
				writes += 1;
				if (full && writes === 2) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
				await handle.writeFile(text, "utf8");
			},
		};
		await expect(createOAuthDeviceIdFile(path, files)).rejects.toThrow("no space left on device");
		expect(writes).toBe(2);
		expect(existsSync(path)).toBe(false);
		expect(readdirSync(dirname(path))).toEqual([]);
		full = false;
		const id = await createOAuthDeviceIdFile(path, files);
		expect(readFileSync(path, "utf8")).toBe(`${id}\n`);
	});

	test("waits for a device id that another creator is still writing", async () => {
		const path = oauthDeviceIdPath(workspace);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, UUID.slice(0, 13), { mode: 0o600 });
		chmodSync(path, 0o600);
		const finish = setTimeout(() => writeFileSync(path, `${UUID}\n`), 60);
		try {
			expect(await resolveOAuthDeviceId(workspace)).toBe(UUID);
		} finally {
			clearTimeout(finish);
		}
	});

	test("refuses a device id path that is a directory", async () => {
		const path = oauthDeviceIdPath(workspace);
		mkdirSync(path, { recursive: true, mode: 0o700 });
		await expect(resolveOAuthDeviceId(workspace)).rejects.toThrow("is unsafe");
		expect(lstatSync(path).isDirectory()).toBe(true);
	});

	test("creates the device id once when independent creators race", async () => {
		const specifier = "./oauth-device-id";
		const first: typeof import("./oauth-device-id") = await import(`${specifier}?creator=first`);
		const second: typeof import("./oauth-device-id") = await import(`${specifier}?creator=second`);
		const ids = await Promise.all([first.resolveOAuthDeviceId(workspace), second.resolveOAuthDeviceId(workspace)]);
		expect(ids[0]).toBe(ids[1]);
		expect(readFileSync(oauthDeviceIdPath(workspace), "utf8").trim()).toBe(ids[0]);
		expect(statSync(oauthDeviceIdPath(workspace)).mode & 0o777).toBe(0o600);
		expect(readdirSync(dirname(oauthDeviceIdPath(workspace))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});
});
