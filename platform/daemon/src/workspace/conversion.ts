import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { attemptAsync, resolveWorkspaceLayout } from "@signet/core";
import { z } from "zod";
import { setOrganizationRequiresTeam } from "../auth/organization-mode-guard";
import {
	claimSchema,
	digest,
	ensureSetupToken,
	IdentityError,
	id,
	keyMaterial,
	matchesHash,
	passwordHash,
	readOrganization,
	readUser,
	secret,
	sessionMaterial,
	userView,
} from "../auth/organization-store";
import { removeSetupToken } from "../auth/setup-token-file";
import { executeClassificationJob } from "../memory/classifications/classifications";
import { hostFeatureSchema } from "../http/server/host-features";
import { logger } from "../runtime/logging/logger";
import { readRemoteHostFeaturesFile, replaceRemoteHostFeaturesFile } from "../runtime/operator/settings";
import {
	applyOrganizationMode,
	modeApplierRegistered,
	type OrganizationMode,
	switchAuthority,
} from "../auth/organization-mode-transition";
import { type RemoteAccessContext, teardownRemoteExposure } from "../http/server/remote-access";
import { updateAuthSetting } from "../config/runtime-file";
import { createConversionSnapshot } from "./snapshot";
import {
	abandonPreparedConversion,
	advanceConversion,
	agentIdTaken,
	beginRevert,
	classificationNameTaken,
	clearConversionError,
	commitConversion,
	type ConversionJob,
	type ConversionPhase,
	type ConversionProgress,
	conversionInventory,
	createConversionJob,
	finishConversion,
	LOCAL_DEFAULT_AGENT,
	labelingJobIds,
	labelingState,
	type LabelingState,
	legacyKeyPlan,
	readConversionJob,
	readOpenConversionJob,
	rearmLabeling,
	recordConversionError,
	revertAuthoritySwitched,
	revertWindowOpen,
	revokeUnacknowledgedKeys,
	switchRevertAuthority,
	unlabelingState,
	vectorClassificationStaged,
} from "./conversion-owner";

const RELOCATED_FILES = ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md", "TOOLS.md", "HEARTBEAT.md", "BOOTSTRAP.md"];
const ORGANIZATION_STUB = "# Organization instructions\n\nShared instructions for everyone in this organization.\n";
const CONNECTOR_PERMISSIONS = ["recall", "remember", "documents", "modify"] as const;
const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const harnessBindingSchema = z
	.object({
		registryKey: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
		harness: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
		agentId: z.string().min(1).max(200),
	})
	.strict();
export const prepareSchema = z
	.object({ snapshot: z.string().min(1).max(4096).optional(), backupRoot: z.string().min(1).max(4096).optional() })
	.strict()
	.refine((input) => !(input.snapshot && input.backupRoot), "Pass a snapshot or a backup root, not both");
export const commitSchema = claimSchema
	.extend({
		harnesses: z.array(harnessBindingSchema).max(32).default([]),
		legacyKeys: z.enum(["assign", "revoke"]).default("assign"),
		hostFeatures: z.array(hostFeatureSchema).max(32).default([]),
		deviceName: z.string().trim().min(1).max(128).default("Host CLI"),
		client: z.enum(["cli", "browser"]).default("cli"),
	})
	.strict();
export const acknowledgeSchema = z
	.object({ keyIds: z.array(z.string().max(200)).max(32), sessionStored: z.boolean() })
	.strict();

function fresh(job: ConversionJob | null, phases: readonly ConversionPhase[]): ConversionJob {
	if (!job) throw new IdentityError(404, "not_found");
	if (job.status === "cancelled")
		throw new IdentityError(409, "conversion_phase", job.error ?? "This conversion was cancelled");
	if (job.status !== "running" || !phases.includes(job.progress.phase))
		throw new IdentityError(409, "conversion_phase", `Conversion is ${job.progress.phase}`);
	return job;
}

function within(root: string, path: string): boolean {
	const rel = relative(resolve(root), resolve(path));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function verifySnapshot(agentsDir: string, snapshot: string): Promise<string> {
	const path = resolve(snapshot);
	if (!isAbsolute(snapshot) || within(agentsDir, path))
		throw new IdentityError(400, "conversion_snapshot_invalid", "The snapshot must live outside the workspace");
	const info = await attemptAsync(() => stat(path));
	if (!info?.isDirectory()) throw new IdentityError(400, "conversion_snapshot_missing");
	if (Date.now() - info.mtimeMs > SNAPSHOT_MAX_AGE_MS)
		throw new IdentityError(409, "conversion_snapshot_stale", "Take a fresh snapshot before converting");
	const database = resolveWorkspaceLayout(path).database;
	if (!within(path, database) || !(await attemptAsync(() => stat(database)))?.isFile())
		throw new IdentityError(400, "conversion_snapshot_incomplete", "The snapshot has no database copy");
	if (!(await attemptAsync(() => stat(join(path, "agent.yaml"))))?.isFile())
		throw new IdentityError(400, "conversion_snapshot_incomplete", "The snapshot has no agent.yaml");
	return path;
}

function emptyProgress(snapshot: string): ConversionProgress {
	return {
		phase: "prepared",
		snapshot,
		claimantId: null,
		organizationAgentId: null,
		classificationId: null,
		sessionId: null,
		deviceId: null,
		keyIds: [],
		assignedLegacyKeyIds: [],
		revokedLegacyKeyIds: [],
		convertedAgentIds: [],
		files: [],
		stubSha256: null,
		hostFeatures: [],
		previousHostFeatures: null,
		controlTokenHash: null,
		changedFiles: [],
	};
}

export function conversionView(
	job: ConversionJob,
	authMode: string,
	labeling: LabelingState | null = null,
	revertAvailable = false,
) {
	const phase = job.progress.phase;
	return {
		revertAvailable,
		jobId: job.id,
		kind: "workspace_conversion",
		status: job.status,
		phase,
		organizationAgentId: job.progress.organizationAgentId,
		snapshot: job.progress.snapshot,
		labeling: { done: phase === "complete", ...(labeling ?? {}) },
		mode: authMode,
		modeApplied: !(
			((phase === "cutover" || phase === "labeling" || phase === "complete") && authMode !== "team") ||
			(phase === "reverted" && authMode === "team")
		),
		changedFiles: job.progress.changedFiles,
		error: job.error,
	};
}

export async function conversionStatus(jobId: string) {
	await settleConversion(jobId);
	return readConversionJob(jobId);
}

export async function conversionStatusView(jobId: string, authMode: string) {
	const job = await conversionStatus(jobId);
	if (!job) return null;
	const classification = job.progress.classificationId;
	const labeling =
		classification && (job.progress.phase === "cutover" || job.progress.phase === "labeling")
			? await labelingState(classification)
			: null;
	const claimant = job.progress.claimantId;
	const revertAvailable =
		job.status === "running" || job.progress.phase === "complete"
			? Boolean(claimant && job.progress.phase !== "prepared" && (await revertWindowOpen(claimant)))
			: false;
	return conversionView(job, authMode, labeling, revertAvailable);
}

export function controlTokenMatches(job: ConversionJob, token: string | undefined): boolean {
	return Boolean(token && matchesHash(token, job.progress.controlTokenHash));
}

export async function prepareConversion(
	agentsDir: string,
	authMode: string,
	raw: unknown,
	options: { readonly browser?: boolean } = {},
) {
	const input = prepareSchema.parse(raw);
	if (options.browser && (input.snapshot || input.backupRoot))
		throw new IdentityError(400, "invalid_request", "The dashboard always snapshots to the default location");
	if (authMode !== "local")
		throw new IdentityError(409, "conversion_requires_local_mode", "Conversion starts from a local workspace");
	const open = await readOpenConversionJob();
	if (open && open.progress.phase !== "prepared")
		return { jobId: open.id, phase: open.progress.phase, resumed: true, snapshot: open.progress.snapshot };
	const organization = await readOrganization();
	if (organization.claimed_at) throw new IdentityError(409, "org_policy", "This Signet is already an organization");
	const inventory = await conversionInventory();
	if (inventory.nullAgentRows > 0)
		throw new IdentityError(
			409,
			"null_agent_rows",
			`${inventory.nullAgentRows} rows have no agent; attribute them with an audited repair before converting`,
		);
	const snapshot = await verifySnapshot(
		agentsDir,
		input.snapshot ?? (await createConversionSnapshot(agentsDir, input.backupRoot)),
	);
	if (open) await abandonPreparedConversion(open.id);
	const jobId = id("job");
	await createConversionJob(jobId, emptyProgress(snapshot), inventory);
	const setupToken = await ensureSetupToken(agentsDir);
	if (!setupToken) throw new IdentityError(409, "org_policy");
	return { jobId, phase: "prepared" as const, resumed: false, snapshot, inventory, setupToken };
}

async function uniqueAgentId(): Promise<string> {
	if (!(await agentIdTaken("organization"))) return "organization";
	for (;;) {
		const candidate = `organization-${secret()
			.slice(0, 8)
			.toLowerCase()
			.replace(/[^a-z0-9]/g, "x")}`;
		if (!(await agentIdTaken(candidate))) return candidate;
	}
}

async function uniqueClassificationName(displayName: string): Promise<string> {
	const base = `Private (${displayName})`.slice(0, 120);
	if (!(await classificationNameTaken(base))) return base;
	for (;;) {
		const candidate = `${base} ${secret().slice(0, 4)}`;
		if (!(await classificationNameTaken(candidate))) return candidate;
	}
}

export async function commitWorkspaceConversion(agentsDir: string, authMode: string, jobId: string, raw: unknown) {
	const input = commitSchema.parse(raw);
	if (authMode !== "local") throw new IdentityError(409, "conversion_requires_local_mode");
	const job = fresh(await readConversionJob(jobId), ["prepared"]);
	const organization = await readOrganization();
	if (organization.claimed_at) throw new IdentityError(409, "org_policy");
	if (!matchesHash(input.setupToken, organization.setup_token_hash)) throw new IdentityError(401, "invalid_credential");
	const inventory = await conversionInventory();
	if (inventory.nullAgentRows > 0) throw new IdentityError(409, "null_agent_rows");
	const agentIds = new Set(inventory.agents.map((agent) => agent.id));
	for (const binding of input.harnesses)
		if (!agentIds.has(binding.agentId))
			throw new IdentityError(400, "conversion_agent_unknown", `Unknown agent ${binding.agentId}`);
	if (new Set(input.harnesses.map((binding) => binding.registryKey)).size !== input.harnesses.length)
		throw new IdentityError(400, "conversion_harness_duplicate");
	const browser = input.client === "browser";
	if (browser && input.harnesses.length > 0)
		throw new IdentityError(400, "invalid_request", "Connect harnesses with signet connect after converting");
	const claimantId = id("usr");
	const deviceId = browser ? null : id("dev");
	const organizationAgentId = await uniqueAgentId();
	const classification = {
		id: id("cls"),
		name: await uniqueClassificationName(input.admin.displayName),
	};
	const session = sessionMaterial(claimantId, browser ? "browser" : "cli", deviceId, organization);
	const expiresAt = new Date(Date.now() + organization.connector_key_ttl_seconds * 1000).toISOString();
	const keys = await Promise.all(
		input.harnesses.map(async (binding) => ({
			binding,
			material: await keyMaterial({
				userId: claimantId,
				sessionId: session.sessionId,
				name: `${binding.harness} connector`,
				kind: "connector",
				agentId: binding.agentId,
				deviceId,
				harness: binding.harness,
				permissions: CONNECTOR_PERMISSIONS,
				expiresAt,
				parentKeyId: null,
			}),
		})),
	);
	const legacy = await legacyKeyPlan();
	if (legacy.length > 1000) throw new IdentityError(409, "conversion_inventory_limit");
	const assigned = input.legacyKeys === "assign" ? legacy.filter((key) => key.user === null).map((key) => key.id) : [];
	const revoked = legacy.filter((key) => !assigned.includes(key.id)).map((key) => key.id);
	const controlToken = secret();
	const progress: ConversionProgress = {
		...job.progress,
		phase: "committed",
		claimantId,
		organizationAgentId,
		classificationId: classification.id,
		sessionId: session.sessionId,
		deviceId,
		keyIds: keys.map((key) => key.material.keyId),
		assignedLegacyKeyIds: assigned,
		revokedLegacyKeyIds: revoked,
		convertedAgentIds: inventory.agents.map((agent) => agent.id),
		hostFeatures: input.hostFeatures,
		controlTokenHash: digest(controlToken),
	};
	await commitConversion({
		jobId,
		setupTokenHash: organization.setup_token_hash ?? "",
		organizationName: input.organizationName,
		claimant: {
			id: claimantId,
			username: input.admin.username,
			displayName: input.admin.displayName,
			email: input.admin.email ?? null,
			passwordHash: await passwordHash(input.admin.password),
		},
		organizationAgentId,
		classification,
		deviceId,
		deviceName: input.deviceName,
		sessionStatements: session.statements,
		keyStatements: keys.map((key) => key.material.statement),
		legacyKeys: input.legacyKeys,
		vectorStaged: await vectorClassificationStaged(),
		progress,
	});
	if (
		!(await attemptAsync(async () => {
			await removeSetupToken(agentsDir);
			return true;
		}))
	)
		logger.warn("auth", "Conversion committed, but the consumed setup-token file could not be removed");
	void runLabeling(jobId, classification.id);
	const user = await readUser(claimantId);
	if (!user) throw new Error("Conversion did not persist its claimant");
	if (browser) {
		await acknowledgeConversion(jobId, { keyIds: [], sessionStored: true });
		const cutover = await cutoverConversion(agentsDir, jobId);
		return {
			jobId,
			phase: cutover.phase,
			client: "browser" as const,
			organizationAgentId,
			mode: cutover.mode,
			modeApplied: cutover.modeApplied,
			user: userView(user),
			session: { accessToken: session.accessToken, csrf: session.csrf, accessExpiresAt: session.accessExpiresAt },
		};
	}
	return {
		client: "cli" as const,
		jobId,
		phase: "committed" as const,
		controlToken,
		organizationAgentId,
		user: userView(user),
		session: {
			sessionId: session.sessionId,
			deviceId,
			accessToken: session.accessToken,
			refreshToken: session.refreshToken,
			accessExpiresAt: session.accessExpiresAt,
			refreshExpiresAt: session.refreshExpiresAt,
		},
		keys: keys.map((key) => ({
			...key.binding,
			keyId: key.material.keyId,
			deviceId,
			secret: key.material.secret,
			expiresAt,
		})),
	};
}

const labelingRuns = new Set<string>();
async function runLabeling(jobId: string, classificationId: string): Promise<void> {
	if (labelingRuns.has(classificationId)) return;
	labelingRuns.add(classificationId);
	try {
		const ran = await attemptAsync(async () => {
			for (const labelJob of await labelingJobIds(classificationId, jobId, false))
				await executeClassificationJob(labelJob, null);
			return true;
		});
		if (!ran) logger.warn("auth", "Conversion labeling paused; signet org convert retries it", { jobId });
		await attemptAsync(() => settleConversion(jobId));
	} finally {
		labelingRuns.delete(classificationId);
	}
}

export async function retryLabeling(jobId: string, authMode: string) {
	const job = fresh(await readConversionJob(jobId), ["cutover", "labeling"]);
	const classification = job.progress.classificationId;
	if (!classification) throw new IdentityError(409, "conversion_phase");
	const rearmed = await rearmLabeling(classification, jobId, false);
	void runLabeling(jobId, classification);
	const view = await conversionStatusView(jobId, authMode);
	return { ...view, rearmed };
}

export async function acknowledgeConversion(jobId: string, raw: unknown) {
	const input = acknowledgeSchema.parse(raw);
	const job = fresh(await readConversionJob(jobId), [
		"committed",
		"credentials_stored",
		"files_relocated",
		"cutover",
		"labeling",
		"complete",
	]);
	if (job.progress.phase !== "committed") return { jobId, phase: job.progress.phase, revoked: [] };
	const acknowledged = new Set(input.keyIds);
	const unacknowledged = job.progress.keyIds.filter((key) => !acknowledged.has(key));
	await revokeUnacknowledgedKeys(
		jobId,
		["committed"],
		{
			...job.progress,
			phase: "credentials_stored",
			keyIds: job.progress.keyIds.filter((key) => acknowledged.has(key)),
		},
		unacknowledged,
	);
	return { jobId, phase: "credentials_stored" as const, revoked: unacknowledged };
}

async function sha256(path: string): Promise<string> {
	return createHash("sha256")
		.update(await readFile(path))
		.digest("hex");
}

async function durableCopy(source: string, target: string): Promise<void> {
	await copyFile(source, target, constants.COPYFILE_EXCL);
	const handle = await open(target, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

function conversionDir(agentsDir: string, jobId: string): string {
	return join(resolveWorkspaceLayout(agentsDir).runtime, "conversions", jobId, "root");
}

async function regularFile(path: string): Promise<boolean> {
	const info = await attemptAsync(() => lstat(path));
	return Boolean(info?.isFile());
}

async function relocateIdentityFiles(agentsDir: string, job: ConversionJob): Promise<ConversionProgress> {
	const agentDir = join(agentsDir, "agents", LOCAL_DEFAULT_AGENT);
	const archive = conversionDir(agentsDir, job.id);
	await mkdir(agentDir, { recursive: true });
	await mkdir(archive, { recursive: true, mode: 0o700 });
	const files = [...job.progress.files];
	for (const name of RELOCATED_FILES) {
		if (files.some((file) => file.name === name)) continue;
		const root = join(agentsDir, name);
		const target = join(agentDir, name);
		const archived = join(archive, name);
		const source = (await regularFile(archived)) ? archived : (await regularFile(root)) ? root : null;
		if (!source) continue;
		const hash = await sha256(source);
		if (await regularFile(target)) {
			if ((await sha256(target)) !== hash)
				throw new IdentityError(
					409,
					"identity_relocation_conflict",
					`agents/${LOCAL_DEFAULT_AGENT}/${name} already exists with different content`,
				);
		} else {
			await rm(`${target}.converting`, { force: true });
			await durableCopy(source, `${target}.converting`);
			if ((await sha256(`${target}.converting`)) !== hash) throw new Error(`Identity copy of ${name} did not verify`);
			await rename(`${target}.converting`, target);
		}
		if (source === root) await rename(root, archived);
		files.push({ name, sha256: hash });
	}
	let stubSha256 = job.progress.stubSha256;
	if (!stubSha256) {
		const stub = join(agentsDir, "AGENTS.md");
		if (!(await regularFile(stub))) {
			const handle = await open(stub, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
			try {
				await handle.writeFile(ORGANIZATION_STUB);
				await handle.sync();
			} finally {
				await handle.close();
			}
		}
		stubSha256 = await sha256(stub);
	}
	const previousHostFeatures = await readRemoteHostFeaturesFile(agentsDir);
	await replaceRemoteHostFeaturesFile(agentsDir, JSON.stringify(job.progress.hostFeatures));
	return { ...job.progress, phase: "files_relocated", files, stubSha256, previousHostFeatures };
}

async function writeAuthMode(agentsDir: string, mode: "team" | "local"): Promise<void> {
	await updateAuthSetting(agentsDir, "mode", mode);
}

async function applyMode(jobId: string, mode: OrganizationMode) {
	try {
		const applied = await applyOrganizationMode(mode);
		await clearConversionError(jobId, "mode_transition_failed");
		return applied;
	} catch (error) {
		await recordConversionError(jobId, "mode_transition_failed");
		throw error;
	}
}

export async function cutoverConversion(agentsDir: string, jobId: string) {
	let job = fresh(await readConversionJob(jobId), ["credentials_stored", "files_relocated", "cutover"]);
	if (job.progress.phase === "credentials_stored") {
		const progress = await relocateIdentityFiles(agentsDir, job);
		await advanceConversion(jobId, ["credentials_stored"], progress);
		job = fresh(await readConversionJob(jobId), ["files_relocated"]);
	}
	if (job.progress.phase === "files_relocated")
		await advanceConversion(jobId, ["files_relocated"], { ...job.progress, phase: "cutover" });
	setOrganizationRequiresTeam(true);
	await writeAuthMode(agentsDir, "team");
	const applied = await applyMode(jobId, "team");
	await settleConversion(jobId);
	return { jobId, phase: "cutover" as const, modeApplied: true, mode: applied.mode, listeners: applied.listeners };
}

export async function settleConversion(jobId?: string): Promise<void> {
	const job = jobId ? await readConversionJob(jobId) : await readOpenConversionJob();
	if (!job || job.status !== "running") return;
	const phase = job.progress.phase;
	if (phase !== "cutover" && phase !== "labeling") return;
	const classification = job.progress.classificationId;
	if (!classification) return;
	const state = await labelingState(classification);
	if (state.failed > 0) {
		await recordConversionError(job.id, "labeling_failed");
		return;
	}
	if (state.pending > 0) {
		if (phase === "cutover") await advanceConversion(job.id, ["cutover"], { ...job.progress, phase: "labeling" });
		return;
	}
	await finishConversion(job.id, { ...job.progress, phase: "complete" });
}

export async function resumeConversionAfterBoot(agentsDir: string, remote: RemoteAccessContext): Promise<void> {
	const job = await readOpenConversionJob();
	if (!job) return;
	if (job.progress.phase === "reverting") {
		logger.warn("auth", "Finishing a revert that a restart interrupted", { jobId: job.id });
		await modeApplierRegistered();
		await revertConversion(agentsDir, job.id, remote);
		return;
	}
	if (job.progress.phase === "cutover" || job.progress.phase === "labeling") {
		const classification = job.progress.classificationId;
		if (!classification) return;
		if ((await rearmLabeling(classification, job.id, false)) > 0)
			logger.warn("auth", "Retrying private labeling jobs that failed before this restart", { jobId: job.id });
		await runLabeling(job.id, classification);
	}
}

async function restoreIdentityFiles(agentsDir: string, job: ConversionJob): Promise<string[]> {
	const changed: string[] = [];
	const agentDir = join(agentsDir, "agents", LOCAL_DEFAULT_AGENT);
	const archive = conversionDir(agentsDir, job.id);
	const stub = join(agentsDir, "AGENTS.md");
	const original = job.progress.files.find((file) => file.name === "AGENTS.md");
	if (job.progress.stubSha256 && (await regularFile(stub))) {
		const current = await sha256(stub);
		const restoredEarlier =
			original !== undefined && current === original.sha256 && !(await regularFile(join(archive, original.name)));
		if (current === job.progress.stubSha256) await rm(stub, { force: true });
		else if (!restoredEarlier) {
			await rename(stub, join(agentsDir, "AGENTS.md.organization"));
			changed.push("AGENTS.md.organization");
		}
	}
	for (const file of job.progress.files) {
		const root = join(agentsDir, file.name);
		const archived = join(archive, file.name);
		const copy = join(agentDir, file.name);
		if (await regularFile(archived)) {
			if (await regularFile(root)) {
				await rename(root, `${root}.after-conversion`);
				changed.push(`${file.name}.after-conversion`);
			}
			await rename(archived, root);
		}
		if (await regularFile(copy)) {
			if ((await sha256(copy)) === file.sha256) await rm(copy, { force: true });
			else {
				await rename(copy, join(agentsDir, `${file.name}.after-conversion`));
				changed.push(`${file.name}.after-conversion`);
			}
		}
	}
	const derived = join(agentDir, "workspace");
	const derivedEntries = await attemptAsync(() => readdir(derived));
	if (derivedEntries?.every((entry) => entry === "AGENTS.md")) await rm(derived, { recursive: true, force: true });
	if ((await attemptAsync(() => readdir(agentDir)))?.length === 0) await rmdir(agentDir);
	await rm(join(resolveWorkspaceLayout(agentsDir).runtime, "conversions", job.id), { recursive: true, force: true });
	return changed;
}

const REVERT_DRAIN_DEADLINE_MS = 30_000;

const revertRuns = new Map<string, ReturnType<typeof runRevert>>();

export function revertConversion(agentsDir: string, jobId: string, remote: RemoteAccessContext) {
	const running = revertRuns.get(jobId);
	if (running) return running;
	const run = runRevert(agentsDir, jobId, remote)
		.catch((error: unknown) => recordRevertFailure(jobId, error))
		.finally(() => revertRuns.delete(jobId));
	revertRuns.set(jobId, run);
	return run;
}

function revertFailureReason(error: unknown): string {
	if (error instanceof IdentityError)
		return error.message === error.reason ? error.reason : `${error.reason}: ${error.message}`;
	return error instanceof Error ? error.message : String(error);
}

async function recordRevertFailure(jobId: string, error: unknown): Promise<never> {
	if (error instanceof IdentityError && error.reason === "conversion_unlabeling") throw error;
	if ((await readConversionJob(jobId))?.progress.phase !== "reverting") throw error;
	const reason = revertFailureReason(error);
	await recordConversionError(jobId, `revert_incomplete: ${reason}`);
	throw new IdentityError(
		503,
		"revert_incomplete",
		`Returning to personal mode did not finish (${reason}); fix the cause and run signet org convert --revert again`,
	);
}

async function runRevert(agentsDir: string, jobId: string, remote: RemoteAccessContext) {
	let job = await readConversionJob(jobId);
	if (!job) throw new IdentityError(404, "not_found");
	if (job.progress.phase === "reverted") {
		const applied = await applyOrganizationMode("local");
		return { jobId, phase: "reverted" as const, modeApplied: true, mode: applied.mode, changedFiles: [] };
	}
	if (job.progress.phase === "prepared") throw new IdentityError(409, "conversion_phase", "Nothing to revert yet");
	if (job.progress.phase !== "reverting") {
		const claimant = job.progress.claimantId;
		const classification = job.progress.classificationId;
		if (!claimant || !classification) throw new IdentityError(409, "conversion_phase");
		if (!(await revertWindowOpen(claimant)))
			throw new IdentityError(
				409,
				"conversion_has_members",
				"Someone else has joined this organization; it can no longer return to personal mode",
			);
		if ((await labelingState(classification)).pending > 0)
			throw new IdentityError(409, "conversion_labeling", "Wait for private labeling to finish, then revert");
	}
	await teardownRemoteExposure(null, remote, { consultTailscale: "when-enabled", trustedProxies: "all" });
	if (job.progress.phase !== "reverting") {
		await beginRevert(jobId, job.progress, { ...job.progress, phase: "reverting" });
		job = fresh(await readConversionJob(jobId), ["reverting"]);
	}
	const classification = job.progress.classificationId;
	if (!classification) throw new IdentityError(409, "conversion_phase");
	const switched = await revertAuthoritySwitched(jobId);
	if (!switched) {
		await rearmLabeling(classification, jobId, true);
		for (const unlabel of await labelingJobIds(classification, jobId, true))
			await executeClassificationJob(unlabel, null);
		const remaining = await unlabelingState(classification, jobId);
		if (remaining.pending > 0 || remaining.failed > 0) {
			await recordConversionError(jobId, "unlabeling_incomplete");
			throw new IdentityError(503, "conversion_unlabeling", "Removing private labels did not finish; run revert again");
		}
	}
	const reverting = job;
	return switchAuthority(REVERT_DRAIN_DEADLINE_MS, async () => {
		if (!switched) await switchRevertAuthority(jobId, reverting.progress);
		setOrganizationRequiresTeam(false);
		const changedFiles = await restoreIdentityFiles(agentsDir, reverting);
		if (reverting.progress.stubSha256)
			await replaceRemoteHostFeaturesFile(agentsDir, reverting.progress.previousHostFeatures);
		await writeAuthMode(agentsDir, "local");
		await finishConversion(jobId, { ...reverting.progress, phase: "reverted", changedFiles });
		const applied = await applyOrganizationMode("local");
		return { jobId, phase: "reverted" as const, modeApplied: true, mode: applied.mode, changedFiles };
	});
}
