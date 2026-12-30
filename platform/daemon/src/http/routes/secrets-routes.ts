import type { Context, Hono } from "hono";
import { z } from "zod";
import { requirePermission } from "../../auth";
import {
	BITWARDEN_MANAGED_FOLDER_SECRET,
	BITWARDEN_SESSION_SECRET,
	getBitwardenStatus,
	listBitwardenFolders,
	migrateLocalSecretsToBitwarden,
} from "../../secrets/bitwarden.js";
import { logger } from "../../runtime/logging/logger.js";
import {
	importOnePasswordSecrets,
	listOnePasswordVaults,
	ONEPASSWORD_SERVICE_ACCOUNT_SECRET,
} from "../../secrets/onepassword.js";
import { recordPluginAuditEvent } from "../../plugins/audit.js";
import type { PluginHostV1 } from "../../plugins/index.js";
import { getDefaultPluginHost, SIGNET_SECRETS_PLUGIN_ID } from "../../plugins/index.js";
import { jsonBody } from "../server/request-body";
import {
	deleteLocalSecretForMigration,
	deleteSecret,
	deleteSecretFromActiveProvider,
	getActiveSecretProvider,
	getLocalSecretValue,
	getSecret,
	getSecretExecJob,
	hasSecret,
	listLocalSecretNames,
	listSecrets,
	normalizeSecretExecTimeoutMs,
	putSecret,
	SecretExecQueueFullError,
	SecretKeyringError,
	setActiveSecretProvider,
	startSecretExecJob,
} from "../../secrets/secrets.js";
import { authConfig } from "./state.js";

function parseOptionalString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (value === 1) return true;
		if (value === 0) return false;
		return undefined;
	}
	if (typeof value === "string") {
		const lower = value.trim().toLowerCase();
		if (lower === "1" || lower === "true") return true;
		if (lower === "0" || lower === "false") return false;
	}
	return undefined;
}

async function readOptionalJsonObject(c: Context): Promise<Record<string, unknown> | null> {
	try {
		const value: unknown = await jsonBody(c)();
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? z.record(z.string(), z.unknown()).parse(value)
			: null;
	} catch {
		return null;
	}
}

function parseOptionalStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const values = value
		.map((entry) => parseOptionalString(entry))
		.filter((entry): entry is string => typeof entry === "string");
	return values.length > 0 ? values : undefined;
}

async function resolveOnePasswordToken(explicitToken?: string): Promise<string> {
	if (explicitToken && explicitToken.length > 0) {
		return explicitToken;
	}

	if (!hasSecret(ONEPASSWORD_SERVICE_ACCOUNT_SECRET)) {
		throw new Error(
			"1Password service account token not configured. Set secret OP_SERVICE_ACCOUNT_TOKEN or call /api/secrets/1password/connect.",
		);
	}

	return getSecret(ONEPASSWORD_SERVICE_ACCOUNT_SECRET);
}

export function registerSecretRoutes(app: Hono, host: PluginHostV1 = getDefaultPluginHost()): void {
	app.use("/api/secrets", async (c, next) => {
		return requirePermission("admin", authConfig)(c, next);
	});
	app.use("/api/secrets/*", async (c, next) => {
		return requirePermission("admin", authConfig)(c, next);
	});

	app.get("/api/secrets", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:list"]);
		if (denied) return denied;
		try {
			const names = await listSecrets();
			const provider = await getActiveSecretProvider();
			return c.json({ secrets: names, provider });
		} catch (e) {
			logger.error("secrets", "Failed to list secrets", e as Error);
			return c.json({ error: "Failed to list secrets" }, 500);
		}
	});

	app.get("/api/secrets/bitwarden/status", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:providers:list"]);
		if (denied) return denied;
		const activeProvider = (await getActiveSecretProvider()) === "bitwarden";
		try {
			const configured = hasSecret(BITWARDEN_SESSION_SECRET);
			const session = configured ? await getSecret(BITWARDEN_SESSION_SECRET) : undefined;
			return c.json(await getBitwardenStatus({ configured, activeProvider, session }));
		} catch (e) {
			const err = e as Error;
			logger.warn("secrets", "Bitwarden status check failed", { error: err.message });
			return c.json({ configured: true, connected: false, activeProvider, error: err.message });
		}
	});

	app.post("/api/secrets/bitwarden/connect", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:providers:configure"]);
		if (denied) return denied;
		try {
			const body = await readOptionalJsonObject(c);
			if (!body) return c.json({ error: "Invalid JSON body" }, 400);
			const session = [body.session, body.token].find(
				(value): value is string => typeof value === "string" && value.trim() !== "",
			);
			if (!session) return c.json({ error: "session is required" }, 400);
			const activate = parseOptionalBoolean(body.activate) ?? false;
			const folderId = parseOptionalString(body.folderId);
			const currentActiveProvider = (await getActiveSecretProvider()) === "bitwarden";
			const status = await getBitwardenStatus({ configured: true, activeProvider: currentActiveProvider, session });
			if (!status.connected) {
				return c.json({ error: status.error ?? "Bitwarden session is not connected", ...status, success: false }, 400);
			}
			await putSecret(BITWARDEN_SESSION_SECRET, session);
			if (folderId) await putSecret(BITWARDEN_MANAGED_FOLDER_SECRET, folderId);
			else await deleteSecret(BITWARDEN_MANAGED_FOLDER_SECRET);
			if (activate) await setActiveSecretProvider("bitwarden");
			logger.info("secrets", "Connected Bitwarden session", { connected: status.connected, activate });
			return c.json({ success: true, ...status, activeProvider: activate || currentActiveProvider });
		} catch (e) {
			const err = e as Error;
			logger.error("secrets", "Failed to connect Bitwarden", err);
			return c.json({ error: err.message }, 400);
		}
	});

	app.delete("/api/secrets/bitwarden/connect", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:providers:configure"]);
		if (denied) return denied;
		try {
			const sessionDeleted = await deleteSecret(BITWARDEN_SESSION_SECRET);
			const folderDeleted = await deleteSecret(BITWARDEN_MANAGED_FOLDER_SECRET);
			await setActiveSecretProvider("local");
			return c.json({
				success: true,
				disconnected: true,
				existed: sessionDeleted || folderDeleted,
				activeProvider: false,
			});
		} catch (e) {
			const err = e as Error;
			logger.error("secrets", "Failed to disconnect Bitwarden", err);
			return c.json({ error: err.message }, 500);
		}
	});

	app.post("/api/secrets/bitwarden/provider", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:providers:configure"]);
		if (denied) return denied;
		const body = await readOptionalJsonObject(c);
		if (!body) return c.json({ error: "Invalid JSON body" }, 400);
		const provider = parseOptionalString(body.provider);
		if (provider !== "local" && provider !== "bitwarden")
			return c.json({ error: "provider must be local or bitwarden" }, 400);
		if (provider === "bitwarden") {
			if (!hasSecret(BITWARDEN_SESSION_SECRET)) return c.json({ error: "Bitwarden is not connected" }, 400);
			const session = await getSecret(BITWARDEN_SESSION_SECRET);
			const status = await getBitwardenStatus({ configured: true, activeProvider: true, session });
			if (!status.connected) {
				return c.json({ error: status.error ?? "Bitwarden session is not connected", ...status, success: false }, 400);
			}
		}
		await setActiveSecretProvider(provider);
		return c.json({ success: true, provider });
	});

	app.get("/api/secrets/bitwarden/folders", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:providers:list"]);
		if (denied) return denied;
		try {
			const session = await getSecret(BITWARDEN_SESSION_SECRET);
			const folders = await listBitwardenFolders(session);
			return c.json({ folders, count: folders.length });
		} catch (e) {
			const err = e as Error;
			logger.error("secrets", "Failed to list Bitwarden folders", err);
			return c.json({ error: err.message }, 400);
		}
	});

	app.post("/api/secrets/bitwarden/migrate", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:providers:configure"]);
		if (denied) return denied;
		try {
			const body = await readOptionalJsonObject(c);
			if (!body) return c.json({ error: "Invalid JSON body" }, 400);
			const session = await getSecret(BITWARDEN_SESSION_SECRET);
			const folderId = parseOptionalString(body.folderId);
			const overwrite = parseOptionalBoolean(body.overwrite) ?? false;
			const dryRun = parseOptionalBoolean(body.dryRun) ?? true;
			const deleteLocal = parseOptionalBoolean(body.deleteLocal) ?? false;
			const localNames = listLocalSecretNames({ includeInternal: false });
			const result = await migrateLocalSecretsToBitwarden({
				session,
				localNames,
				getLocalSecret: getLocalSecretValue,
				deleteLocalSecret: deleteLocalSecretForMigration,
				folderId,
				overwrite,
				dryRun,
				deleteLocal,
			});
			return c.json({ success: true, ...result });
		} catch (e) {
			const err = e as Error;
			logger.error("secrets", "Failed to migrate local secrets to Bitwarden", err);
			return c.json({ error: err.message }, 400);
		}
	});

	app.get("/api/secrets/1password/status", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:providers:list"]);
		if (denied) return denied;
		try {
			const configured = hasSecret(ONEPASSWORD_SERVICE_ACCOUNT_SECRET);
			if (!configured) {
				return c.json({ configured: false, connected: false, vaults: [] });
			}

			const token = await resolveOnePasswordToken();
			const vaults = await listOnePasswordVaults(token);
			return c.json({
				configured: true,
				connected: true,
				vaultCount: vaults.length,
				vaults,
			});
		} catch (e) {
			const err = e as Error;
			logger.warn("secrets", "1Password status check failed", { error: err.message });
			return c.json({
				configured: true,
				connected: false,
				error: err.message,
				vaults: [],
			});
		}
	});

	app.post("/api/secrets/1password/connect", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:providers:configure"]);
		if (denied) return denied;
		try {
			const body = await readOptionalJsonObject(c);
			if (!body) {
				return c.json({ error: "Invalid JSON body" }, 400);
			}

			const token = parseOptionalString(body.token);
			if (!token) {
				return c.json({ error: "token is required" }, 400);
			}

			const vaults = await listOnePasswordVaults(token);
			await putSecret(ONEPASSWORD_SERVICE_ACCOUNT_SECRET, token);

			logger.info("secrets", "Connected 1Password service account", {
				vaultCount: vaults.length,
			});

			return c.json({
				success: true,
				connected: true,
				vaultCount: vaults.length,
				vaults,
			});
		} catch (e) {
			const err = e as Error;
			logger.error("secrets", "Failed to connect 1Password service account", err);
			return c.json({ error: err.message }, 400);
		}
	});

	app.delete("/api/secrets/1password/connect", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:providers:configure"]);
		if (denied) return denied;
		try {
			const deleted = await deleteSecret(ONEPASSWORD_SERVICE_ACCOUNT_SECRET);
			return c.json({ success: true, disconnected: true, existed: deleted });
		} catch (e) {
			const err = e as Error;
			logger.error("secrets", "Failed to disconnect 1Password service account", err);
			return c.json({ error: err.message }, 500);
		}
	});

	app.get("/api/secrets/1password/vaults", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:providers:list"]);
		if (denied) return denied;
		try {
			const token = await resolveOnePasswordToken();
			const vaults = await listOnePasswordVaults(token);
			return c.json({ vaults, count: vaults.length });
		} catch (e) {
			const err = e as Error;
			logger.error("secrets", "Failed to list 1Password vaults", err);
			return c.json({ error: err.message }, 400);
		}
	});

	app.post("/api/secrets/1password/import", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:providers:configure"]);
		if (denied) return denied;
		try {
			const body = await readOptionalJsonObject(c);
			if (!body) {
				return c.json({ error: "Invalid JSON body" }, 400);
			}

			const token = await resolveOnePasswordToken(parseOptionalString(body.token));
			const vaults = parseOptionalStringArray(body.vaults);
			const prefix = parseOptionalString(body.prefix) ?? "OP";
			const overwrite = parseOptionalBoolean(body.overwrite) ?? false;

			const result = await importOnePasswordSecrets({
				token,
				vaults,
				prefix,
				overwrite,
				hasSecret,
				putSecret,
			});

			logger.info("secrets", "Imported secrets from 1Password", {
				vaultsScanned: result.vaultsScanned,
				itemsScanned: result.itemsScanned,
				importedCount: result.importedCount,
				errorCount: result.errorCount,
			});

			return c.json({ success: true, ...result });
		} catch (e) {
			const err = e as Error;
			logger.error("secrets", "Failed to import 1Password secrets", err);
			return c.json({ error: err.message }, 400);
		}
	});

	app.post("/api/secrets/exec", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:exec"]);
		if (denied) return denied;
		try {
			const body = (await jsonBody(c)()) as {
				command?: string;
				secrets?: Record<string, string>;
				timeoutMs?: number;
			};

			if (typeof body.command !== "string" || body.command.trim().length === 0) {
				return c.json({ error: "command is required" }, 400);
			}
			const secrets = body.secrets;
			if (
				!secrets ||
				typeof secrets !== "object" ||
				Array.isArray(secrets) ||
				Object.keys(secrets).length === 0 ||
				Object.values(secrets).some((value) => typeof value !== "string" || value.trim().length === 0)
			) {
				return c.json({ error: "non-empty secrets map is required" }, 400);
			}

			const timeoutMs = normalizeSecretExecTimeoutMs(body.timeoutMs);
			const job = startSecretExecJob(body.command, secrets, { timeoutMs });
			logger.info("secrets", "exec_with_secrets queued", {
				jobId: job.id,
				secretCount: Object.keys(secrets).length,
				timeoutMs,
			});
			return c.json(job, 202);
		} catch (e) {
			const err = e as Error;
			logger.error("secrets", "exec_with_secrets failed", err);
			return c.json({ error: err.message }, err instanceof SecretExecQueueFullError ? 429 : 500);
		}
	});

	app.get("/api/secrets/exec/:jobId", (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:exec"]);
		if (denied) return denied;
		const job = getSecretExecJob(c.req.param("jobId"));
		if (!job) return c.json({ error: "secret exec job not found" }, 404);
		return c.json(job);
	});

	app.post("/api/secrets/:name/exec", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:exec"]);
		if (denied) return denied;
		const { name } = c.req.param();
		try {
			const body = (await jsonBody(c)()) as {
				command?: string;
				secrets?: Record<string, string>;
				timeoutMs?: number;
			};

			if (typeof body.command !== "string" || body.command.trim().length === 0) {
				return c.json({ error: "command is required" }, 400);
			}

			const secretRefs: Record<string, string> = body.secrets === undefined ? { [name]: name } : body.secrets;
			if (
				!secretRefs ||
				typeof secretRefs !== "object" ||
				Array.isArray(secretRefs) ||
				Object.keys(secretRefs).length === 0 ||
				Object.values(secretRefs).some((value) => typeof value !== "string" || value.trim().length === 0)
			) {
				return c.json({ error: "non-empty secrets map is required" }, 400);
			}
			const timeoutMs = normalizeSecretExecTimeoutMs(body.timeoutMs);
			const job = startSecretExecJob(body.command, secretRefs, { timeoutMs });
			logger.info("secrets", "exec_with_secrets queued", { name, jobId: job.id, timeoutMs });
			return c.json(job, 202);
		} catch (e) {
			const err = e as Error;
			logger.error("secrets", "exec_with_secrets failed", err, { name });
			return c.json({ error: err.message }, err instanceof SecretExecQueueFullError ? 429 : 500);
		}
	});

	app.post("/api/secrets/:name", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:write"]);
		if (denied) return denied;
		const { name } = c.req.param();
		try {
			const body = (await jsonBody(c)()) as { value?: string; authorizeKeyring?: boolean };
			if (typeof body.value !== "string" || body.value.length === 0) {
				return c.json({ error: "value is required" }, 400);
			}
			if (body.authorizeKeyring !== undefined && typeof body.authorizeKeyring !== "boolean")
				return c.json({ error: "authorizeKeyring must be a boolean" }, 400);
			await putSecret(name, body.value, {
				allowInteraction: body.authorizeKeyring === true,
				signal: c.req.raw.signal,
			});
			logger.info("secrets", "Secret stored", { name });
			return c.json({ success: true, name });
		} catch (e) {
			if (e instanceof SecretKeyringError && (e.state === "locked" || e.state === "permission-denied")) {
				const authorizationRequired = process.platform === "darwin" && e.authorizationRequired;
				return c.json(
					{
						code: "keyring-locked",
						authorizationRequired,
						error: authorizationRequired
							? "macOS Keychain has not granted this Signet installation access to your encrypted vault. Your API key has not been saved. Authorize access and choose Always Allow in the system prompt."
							: "The system keyring is locked or access was denied. Unlock your login keyring, then retry saving the secret. Your credential has not been saved.",
					},
					423,
				);
			}
			const err = e as Error;
			logger.error("secrets", "Failed to store secret", err, { name });
			return c.json({ error: err.message }, 400);
		}
	});

	app.delete("/api/secrets/:name", async (c) => {
		const denied = rejectIfCapabilityDenied(c, host, ["secrets:delete"]);
		if (denied) return denied;
		const { name } = c.req.param();
		try {
			const deleted = await deleteSecretFromActiveProvider(name);
			if (!deleted) return c.json({ error: `Secret '${name}' not found` }, 404);
			logger.info("secrets", "Secret deleted", { name });
			return c.json({ success: true, name });
		} catch (e) {
			logger.error("secrets", "Failed to delete secret", e as Error, { name });
			return c.json({ error: (e as Error).message }, 500);
		}
	});
}

function rejectIfCapabilityDenied(
	c: Context,
	host: PluginHostV1,
	requiredCapabilities: readonly string[],
): Response | null {
	const check = host.checkCapabilities(SIGNET_SECRETS_PLUGIN_ID, requiredCapabilities);
	if (check.allowed) return null;
	const body = {
		error: check.reason ?? "Plugin capability denied",
		pluginId: check.pluginId,
		status: check.status,
		missingCapabilities: check.missingCapabilities,
	};
	recordPluginAuditEvent({
		event: "plugin.capability_denied",
		pluginId: check.pluginId,
		result: "denied",
		source: "secrets-routes",
		data: {
			path: c.req.path,
			method: c.req.method,
			status: check.status,
			httpStatus: check.httpStatus,
			requiredCapabilities,
			missingCapabilities: check.missingCapabilities,
		},
	});
	if (check.httpStatus === 404) return c.json(body, 404);
	if (check.httpStatus === 503) return c.json(body, 503);
	return c.json(body, 403);
}
