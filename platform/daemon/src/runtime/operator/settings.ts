import { atomicPrivateWrite } from "@signet/core/private-state";
import { localTransportIdentity } from "../../http/server/local-endpoint";
import {
	hostFeatureSchema,
	remoteHostFeatures,
	remoteHostFeaturesSchema,
	replaceRemoteHostFeatures,
	remoteHostFeatureStatus,
} from "../../http/server/host-features";
import { constants } from "node:fs";
import { open, readFile, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { formatYaml, parseRoutingConfig, parseSimpleYaml } from "@signet/core";
import { z } from "zod";
import { unrestrictedAdministratorSession, type Principal } from "../../auth/principal";
import { canActAs, organizationAgentOf, principalAccess } from "../../auth/agent-access";
import { requireAdmin } from "../../auth/organization-operations";
import { auditStatement, IdentityError, organizationWrite } from "../../auth/organization-store";
import { classificationCall, classificationRead } from "../../memory/classifications/classifications";
import { isolationPrincipal } from "../../auth/principal";
import { operatorActor, operatorRequest } from "./jobs";
import {
	operatorEmbeddingSchema,
	operatorInferenceSchema,
	operatorSettingsInputSchema,
	operatorSourceDefaultsSchema,
	type OperatorSettings,
} from "./settings-contract";
import { pipelineTransition, setPipelineTransition } from "../../http/routes/state";
import { refreshOutcome } from "../../config/apply";
import {
	publishRuntimeConfig,
	readRuntimeConfigFile,
	requireValidConfig,
	writeWorkspaceFile,
} from "../../config/runtime-file";
import { hasSecret } from "../../secrets/secrets";
import { normalizeTrustedProxies } from "../../auth/request-network";

function record(value: unknown): Record<string, unknown> {
	return value === undefined ? {} : z.record(z.string(), z.unknown()).parse(value);
}
export async function authorizeOperator(p: Principal) {
	try {
		requireAdmin(p);
		if (!unrestrictedAdministratorSession(p))
			throw new IdentityError(403, "permission", "Requires an unrestricted administrator session");
		await operatorRequest({ op: "authorize-global", actor: operatorActor(p) });
	} catch (error) {
		await organizationWrite([
			auditStatement(p, "operator.settings_denied", "operator", "settings", undefined, "denied"),
		]);
		throw error;
	}
}
async function instructions(workspace: string): Promise<string | null> {
	let file: Awaited<ReturnType<typeof open>>;
	try {
		file = await open(join(workspace, "AGENTS.md"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
	try {
		if (!(await file.stat()).isFile()) throw new IdentityError(400, "instructions_not_regular");
		const bytes = Buffer.alloc(65537);
		let offset = 0;
		const deadline = Date.now() + 5000;
		while (offset < bytes.length) {
			if (Date.now() >= deadline) throw new IdentityError(503, "instructions_read_deadline");
			const result = await file.read(bytes, offset, bytes.length - offset, offset);
			if (!result.bytesRead) break;
			offset += result.bytesRead;
		}
		if (offset > 65536) throw new IdentityError(413, "instructions_too_large");
		return bytes.subarray(0, offset).toString("utf8");
	} finally {
		await file.close();
	}
}
function projection(root: Record<string, unknown>, text: string, organizationAgentId: string): OperatorSettings {
	const inference = record(root.inference);
	const reference = record(record(inference.workloads).memoryExtraction).target;
	const [targetId, modelId] = typeof reference === "string" ? reference.split("/") : [];
	const target = targetId ? record(record(inference.targets)[targetId]) : {};
	const account = typeof target.account === "string" ? record(record(inference.accounts)[target.account]) : {};
	const configured = inference.enabled !== false && typeof target.executor === "string";
	const embedding = record(root.embedding);
	const setup = record(root.organizationSetup);
	const apiKey = embedding.api_key;
	return {
		inference: operatorInferenceSchema.parse(
			configured
				? {
						provider: target.executor,
						model: modelId ? record(record(target.models)[modelId]).model : "",
						endpoint: target.endpoint ?? null,
						credentialRef: account.credentialRef ?? null,
						allowRemote: record(record(inference.taskClasses).memory_extraction).privacy === "remote_ok",
					}
				: { provider: "none", model: "", endpoint: null, credentialRef: null, allowRemote: false },
		),
		embedding: operatorEmbeddingSchema.parse({
			provider: embedding.provider ?? "native",
			model: embedding.model ?? "nomic-embed-text-v1.5",
			dimensions: embedding.dimensions ?? 768,
			endpoint: embedding.base_url === "" ? null : (embedding.base_url ?? embedding.baseUrl ?? null),
			credentialRef: typeof apiKey === "string" && apiKey.startsWith("$secret:") ? apiKey.slice(8) : null,
		}),
		instructions: text,
		sourcesDefaults: operatorSourceDefaultsSchema.parse(
			setup.sourcesDefaults ?? { agentId: organizationAgentId, classificationId: null },
		),
		complete: setup.complete === true,
		trustedProxies: z
			.array(z.string())
			.catch([])
			.parse(record(root.auth).trustedProxies ?? []),
	};
}
function requireOrganizationAgent(p: Principal): string {
	const agentId = organizationAgentOf(p);
	if (!agentId) throw new IdentityError(403, "org_policy");
	return agentId;
}
export async function getOperatorSettings(p: Principal, workspace: string): Promise<OperatorSettings> {
	await authorizeOperator(p);
	if (pipelineTransition) throw new IdentityError(409, "config_transition");
	const config = await readRuntimeConfigFile(workspace, true);
	const result = projection(
		record(parseSimpleYaml(config.text)),
		(await instructions(workspace)) ?? "",
		requireOrganizationAgent(p),
	);
	await organizationWrite([auditStatement(p, "operator.settings_read", "operator", "settings")]);
	return result;
}
export async function setOperatorSettings(p: Principal, workspace: string, raw: unknown): Promise<OperatorSettings> {
	await authorizeOperator(p);
	return writeOperatorSettings(p, workspace, raw, authorizeOperator);
}
export async function writeOperatorSettings(
	p: Principal,
	workspace: string,
	raw: unknown,
	recheck: (p: Principal) => Promise<void>,
): Promise<OperatorSettings> {
	const input = operatorSettingsInputSchema.parse(raw);
	if (pipelineTransition) throw new IdentityError(409, "config_transition");
	setPipelineTransition(true);
	try {
		const previous = await readRuntimeConfigFile(workspace, true);
		const root = record(parseSimpleYaml(previous.text));
		const beforeInstructions = await instructions(workspace);
		let nextInstructions = beforeInstructions ?? "";
		if (input.section === "inference" || input.section === "embedding") {
			if (input.value.credentialRef && !(await hasSecret(input.value.credentialRef)))
				throw new IdentityError(400, "secret_unavailable", "Store this reference in Secrets first");
		}
		if (input.section === "inference") {
			const value = input.value;
			const current = record(root.inference);
			root.inference = {
				...current,
				enabled: value.provider !== "none",
				accounts: {
					...record(current.accounts),
					organization: {
						kind: "api",
						providerFamily: value.provider,
						...(value.credentialRef ? { credentialRef: value.credentialRef } : {}),
					},
				},
				targets: {
					...record(current.targets),
					organization: {
						executor: value.provider === "none" ? "openai-compatible" : value.provider,
						...(value.endpoint ? { endpoint: value.endpoint } : {}),
						...(value.credentialRef ? { account: "organization" } : {}),
						models: { default: { model: value.model || "unconfigured" } },
					},
				},
				workloads: {
					...record(current.workloads),
					memoryExtraction: { target: "organization/default", taskClass: "memory_extraction" },
				},
				taskClasses: {
					...record(current.taskClasses),
					memory_extraction: {
						...record(record(current.taskClasses).memory_extraction),
						privacy: value.allowRemote ? "remote_ok" : "local_only",
					},
				},
				policies: {
					...record(current.policies),
					organization: { mode: "automatic", defaultTargets: ["organization/default"], fallbackTargets: [] },
				},
				defaultPolicy: "organization",
			};
			if (!parseRoutingConfig(root).ok) throw new IdentityError(400, "invalid_routing_settings");
		} else if (input.section === "embedding") {
			const value = input.value;
			const currentEmbedding = record(root.embedding);
			delete currentEmbedding.baseUrl;
			root.embedding = {
				...currentEmbedding,
				provider: value.provider,
				model: value.model,
				dimensions: value.dimensions,
				base_url: value.endpoint ?? "",
				api_key: value.credentialRef ? `$secret:${value.credentialRef}` : "",
			};
		} else if (input.section === "sourcesDefaults") {
			const agent = principalAccess(p)?.agents.find((item) => item.id === input.value.agentId);
			if (!agent || !canActAs(p, agent, organizationAgentOf(p))) throw new IdentityError(403, "agent_not_permitted");
			if (input.value.classificationId) {
				await classificationCall(
					classificationRead(isolationPrincipal(p), {
						op: "get",
						id: input.value.classificationId,
						includePrincipals: false,
					}),
				);
			}
			root.organizationSetup = { ...record(root.organizationSetup), sourcesDefaults: input.value };
		} else if (input.section === "instructions") {
			if (Buffer.byteLength(input.value) > 65536) throw new IdentityError(413, "instructions_too_large");
			nextInstructions = input.value;
		} else if (input.section === "trustedProxies") {
			try {
				normalizeTrustedProxies(input.value);
			} catch {
				throw new IdentityError(400, "invalid_trusted_proxies", "Use IP addresses or CIDRs for trusted proxies");
			}
			root.auth = { ...record(root.auth), trustedProxies: input.value };
		} else root.organizationSetup = { ...record(root.organizationSetup), complete: true };
		const next = projection(root, nextInstructions, requireOrganizationAgent(p));
		const instructionsFile = input.section === "instructions" ? join(workspace, "AGENTS.md") : null;
		const text = formatYaml(root);
		if (instructionsFile === null) requireValidConfig(workspace, text);
		await organizationWrite([
			auditStatement(p, "operator.settings_update_started", "operator", "settings", { section: input.section }),
		]);
		await recheck(p);
		try {
			if (instructionsFile !== null) await writeWorkspaceFile(instructionsFile, nextInstructions);
			else await refreshOutcome((await publishRuntimeConfig(workspace, text)).refreshed);
			await organizationWrite([
				auditStatement(p, "operator.settings_updated", "operator", "settings", { section: input.section }),
			]);
		} catch (error) {
			if (instructionsFile === null) await publishRuntimeConfig(workspace, previous.text);
			else if (beforeInstructions === null) await unlink(instructionsFile);
			else await writeWorkspaceFile(instructionsFile, beforeInstructions);
			await organizationWrite([
				auditStatement(
					p,
					"operator.settings_update_failed",
					"operator",
					"settings",
					{ section: input.section },
					"failed",
				),
			]);
			throw error;
		}
		return next;
	} finally {
		setPipelineTransition(false);
	}
}

const remoteFeaturesFile = "remote-host-features.json";
let remoteFeaturesBusy = false;
let policyStatus = "ignored";
export function remoteHostPolicyStatus(): string {
	return policyStatus;
}
export async function loadRemoteHostFeatures(workspace: string, organization = true): Promise<string> {
	replaceRemoteHostFeatures([]);
	policyStatus = "ignored";
	if (!organization) return policyStatus;
	try {
		await readRemoteHostFeatures(workspace);
		policyStatus = "valid";
	} catch (error) {
		policyStatus = `invalid(${error instanceof IdentityError ? error.reason : "remote_features_invalid"})`;
	}
	return policyStatus;
}
async function readRemoteHostFeatures(workspace: string): Promise<void> {
	let file: Awaited<ReturnType<typeof open>>;
	try {
		file = await open(
			join(workspace, remoteFeaturesFile),
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
		throw error;
	}
	try {
		const stat = await file.stat();
		if (
			!stat.isFile() ||
			stat.size > 4096 ||
			(process.getuid && stat.uid !== process.getuid()) ||
			(stat.mode & 0o077) !== 0
		)
			throw new IdentityError(409, "remote_features_file_unsafe");
		const bytes = Buffer.alloc(4097);
		const result = await file.read(bytes, 0, bytes.length, 0);
		if (result.bytesRead > 4096) throw new IdentityError(413, "remote_features_too_large");
		replaceRemoteHostFeatures(
			remoteHostFeaturesSchema.parse(JSON.parse(bytes.subarray(0, result.bytesRead).toString("utf8"))),
		);
	} finally {
		await file.close();
	}
}
export async function readRemoteHostFeaturesFile(workspace: string): Promise<string | null> {
	try {
		return await readFile(join(workspace, remoteFeaturesFile), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}
export async function replaceRemoteHostFeaturesFile(workspace: string, content: string | null): Promise<void> {
	if (remoteFeaturesBusy) throw new IdentityError(409, "config_transition");
	remoteFeaturesBusy = true;
	try {
		if (content === null) await rm(join(workspace, remoteFeaturesFile), { force: true });
		else
			await atomicPrivateWrite(
				join(workspace, remoteFeaturesFile),
				JSON.stringify(remoteHostFeaturesSchema.parse(JSON.parse(content))),
			);
	} finally {
		remoteFeaturesBusy = false;
	}
}
export function getRemoteHostFeatures(p: Principal) {
	if (!localTransportIdentity()) requireAdmin(p);
	return remoteHostFeatureStatus();
}
export async function setRemoteHostFeature(p: Principal, workspace: string, raw: unknown, allow: boolean) {
	if (!localTransportIdentity() || !p.osIdentity) throw new IdentityError(403, "host_operation_local_only");
	const feature = hostFeatureSchema.parse(raw);
	if (remoteFeaturesBusy) throw new IdentityError(409, "config_transition");
	remoteFeaturesBusy = true;
	const before = remoteHostFeatures();
	const next = allow ? [...new Set([...before, feature])] : before.filter((item) => item !== feature);
	try {
		await organizationWrite([
			auditStatement(p, "operator.remote_features_update_started", "host_feature", feature, { allow, ...p.osIdentity }),
		]);
		await atomicPrivateWrite(join(workspace, remoteFeaturesFile), JSON.stringify(next));
		try {
			await organizationWrite([
				auditStatement(p, "operator.remote_features_updated", "host_feature", feature, { allow, ...p.osIdentity }),
			]);
		} catch (error) {
			await atomicPrivateWrite(join(workspace, remoteFeaturesFile), JSON.stringify(before));
			throw error;
		}
		replaceRemoteHostFeatures(next);
		policyStatus = "valid";
		return remoteHostFeatureStatus();
	} finally {
		remoteFeaturesBusy = false;
	}
}
