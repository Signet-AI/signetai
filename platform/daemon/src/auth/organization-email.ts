import { attemptAsync } from "@signet/core";
import { z } from "zod";
import type { DbOwnerStatement } from "../db/owner/protocol";
import { dbOwnerQuery, dbOwnerTransaction } from "../db/owner/runtime";
import {
	EMAIL_PRESETS,
	EMAIL_PRESET_IDS,
	EMAIL_SECURITY,
	EmailSendError,
	describeSendError,
	loopbackHost,
	type OutgoingEmail,
	type SmtpConfig,
	sendSmtp,
} from "./smtp";
import { operatorActor, operatorRequest } from "../runtime/operator/jobs";
import { logger } from "../runtime/logging/logger";
import { deleteSecretFromActiveProvider, getSecret, putSecret } from "../secrets/secrets";
import { requireAdmin } from "./organization-operations";
import {
	auditStatement,
	digest,
	EMAIL_MATCH_SQL,
	IdentityError,
	id,
	NO_PUBLIC_URL_MAIL,
	newPasswordSchema,
	organizationFromRow,
	type OrganizationRow,
	organizationLink,
	organizationQuery,
	organizationWrite,
	passwordHash,
	readOrganization,
	readUser,
	secret,
	statement,
	type StoredOrganizationRow,
	unsendableMailStatement,
	voidPasswordResetStatements,
} from "./organization-store";
import { type Principal, unrestrictedAdministratorSession } from "./principal";
import { AuthRateLimiter } from "./rate-limiter";

export interface EmailSettingsRow {
	readonly preset: string;
	readonly host: string;
	readonly port: number;
	readonly security: (typeof EMAIL_SECURITY)[number];
	readonly username: string | null;
	readonly password_ref: string | null;
	readonly from_name: string;
	readonly from_address: string;
	readonly reply_to: string | null;
	readonly password_reset: number;
	readonly updated_at: string;
}

export const OUTBOX_MAX_ATTEMPTS = 5;
const OUTBOX_BATCH = 5;
const OUTBOX_LEASE_MS = 120_000;
const OUTBOX_RUN_MS = 60_000;
const OUTBOX_INTERVAL_MS = 15_000;
const OUTBOX_RETENTION_DAYS = 30;
const SEND_DEADLINE_MS = 30_000;
const TEST_DEADLINE_MS = 20_000;
const SECRET_DEADLINE_MS = 10_000;
export const RESET_TOKEN_TTL_MS = 30 * 60_000;
const INVITE_TTL_MS = 7 * 86400_000;
const RESET_QUEUE_LIMIT = 64;
const RESET_LIVE_LINKS = 3;
const RESET_ADDRESS_WINDOW_MS = 60 * 60_000;
const RESET_CLIENT_WINDOW_MS = 15 * 60_000;
const LINK_STILL_OPEN_SQL =
	"(CASE email_outbox.kind WHEN 'invite' THEN EXISTS (SELECT 1 FROM user_invites WHERE user_invites.id=email_outbox.ref_id AND user_invites.used_at IS NULL AND user_invites.expires_at>?) ELSE EXISTS (SELECT 1 FROM password_reset_tokens t JOIN users u ON u.id=t.user_id WHERE t.id=email_outbox.ref_id AND t.used_at IS NULL AND t.expires_at>? AND u.status='active' AND u.password_hash IS NOT NULL) AND EXISTS (SELECT 1 FROM organization o JOIN email_settings s ON s.id=1 WHERE o.id=1 AND o.claimed_at IS NOT NULL AND o.password_login=1 AND o.require_sso=0 AND s.password_reset=1) END)";

const address = z.email().max(320);
const singleLine = (max: number) =>
	z
		.string()
		.trim()
		.min(1)
		.max(max)
		.refine((value) => !/[\r\n]/.test(value), "Must be a single line");
const hostSchema = z
	.string()
	.trim()
	.min(1)
	.max(253)
	.regex(
		/^(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|[0-9A-Fa-f:.]+|\[[0-9A-Fa-f:.]+\])$/,
		"Enter a host name such as smtp.example.com",
	)
	.transform((host) => (host.startsWith("[") ? host.slice(1, -1) : host));
const settingsInput = z
	.object({
		preset: z.enum(EMAIL_PRESET_IDS),
		host: hostSchema,
		port: z.number().int().min(1).max(65535),
		security: z.enum(EMAIL_SECURITY),
		username: singleLine(320).nullable().optional(),
		password: z.string().min(1).max(4096).optional(),
		fromName: singleLine(128),
		fromAddress: address,
		replyTo: address.nullable().optional(),
		passwordReset: z.boolean().optional(),
	})
	.strict()
	.superRefine((value, context) => {
		if (value.security === "none" && !loopbackHost(value.host))
			context.addIssue({
				code: "custom",
				path: ["security"],
				message: "Unencrypted SMTP is only allowed to a server on this machine",
			});
	});

function readEmailSettings(): Promise<EmailSettingsRow | null> {
	return organizationQuery<EmailSettingsRow | null>(statement("SELECT * FROM email_settings WHERE id=1", [], "get"));
}

function settingsView(row: EmailSettingsRow) {
	return {
		preset: row.preset,
		host: row.host,
		port: row.port,
		security: row.security,
		username: row.username,
		passwordSet: row.password_ref !== null,
		fromName: row.from_name,
		fromAddress: row.from_address,
		replyTo: row.reply_to,
		passwordReset: row.password_reset === 1,
		updatedAt: row.updated_at,
	};
}

function requireEmailAdministrator(p: Principal): void {
	if (!unrestrictedAdministratorSession(p))
		throw new IdentityError(403, "permission", "Requires an unrestricted administrator session");
}

export async function emailStatus(p: Principal) {
	requireAdmin(p);
	const [row, org, counts] = await Promise.all([
		readEmailSettings(),
		readOrganization(),
		organizationQuery<readonly { status: string; count: number }[]>(
			statement(
				"SELECT status,count(*) AS count FROM email_outbox WHERE status='queued' OR (status='failed' AND updated_at>?) GROUP BY status",
				[new Date(Date.now() - 7 * 86400_000).toISOString()],
				"all",
			),
		),
	]);
	return {
		configured: row !== null,
		settings: row ? settingsView(row) : null,
		presets: EMAIL_PRESETS,
		publicUrl: org.public_url,
		outbox: {
			queued: counts.find((entry) => entry.status === "queued")?.count ?? 0,
			failedLastWeek: counts.find((entry) => entry.status === "failed")?.count ?? 0,
		},
	};
}

async function readSecretWithin(reference: string): Promise<string> {
	const value = await Promise.race([
		getSecret(reference),
		new Promise<never>((_resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Secret read timed out")), SECRET_DEADLINE_MS);
			timer.unref?.();
		}),
	]);
	return value;
}

export async function setEmailSettings(p: Principal, input: unknown) {
	requireEmailAdministrator(p);
	const actor = operatorActor(p);
	await operatorRequest({ op: "authorize-global", actor });
	const data = settingsInput.parse(input);
	const current = await readEmailSettings();
	const username = data.username ?? null;
	const serverChanged =
		current !== null &&
		(current.host.toLowerCase() !== data.host.toLowerCase() ||
			current.port !== data.port ||
			current.security !== data.security ||
			current.username !== username);
	if (username && !data.password && current?.password_ref && serverChanged)
		throw new IdentityError(
			400,
			"smtp_password_required",
			"Enter the password or API key again when you change the host, port, security or username",
		);
	const generated = username && data.password ? `SIGNET_SMTP_${crypto.randomUUID().replaceAll("-", "")}` : null;
	const reference = username ? (generated ?? current?.password_ref ?? null) : null;
	if (username && !reference)
		throw new IdentityError(400, "password_required", "Enter the password or API key for this SMTP account");
	if (generated && data.password) {
		const password = data.password;
		const stored = await attemptAsync(async () => {
			await putSecret(generated, password, {
				allowInteraction: false,
				signal: AbortSignal.timeout(SECRET_DEADLINE_MS),
				onKeyringAuthorization: async () => {
					await operatorRequest({ op: "authorize-global", actor });
				},
			});
			if ((await readSecretWithin(generated)) !== password) throw new Error("verification_failed");
			return true;
		});
		if (!stored) {
			await attemptAsync(() => deleteSecretFromActiveProvider(generated));
			throw new IdentityError(
				503,
				"secret_store_unavailable",
				"Signet Secrets is unavailable; unlock or configure the instance secret store on its host",
			);
		}
	}
	const now = new Date().toISOString();
	const passwordReset = data.passwordReset ?? (current ? current.password_reset === 1 : true);
	try {
		await organizationWrite([
			...(passwordReset
				? []
				: voidPasswordResetStatements(null, "Password reset was turned off before this email was sent", now)),
			statement(
				"INSERT INTO email_settings (id,preset,host,port,security,username,password_ref,from_name,from_address,reply_to,password_reset,updated_at,updated_by) VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET preset=excluded.preset,host=excluded.host,port=excluded.port,security=excluded.security,username=excluded.username,password_ref=excluded.password_ref,from_name=excluded.from_name,from_address=excluded.from_address,reply_to=excluded.reply_to,password_reset=excluded.password_reset,updated_at=excluded.updated_at,updated_by=excluded.updated_by",
				[
					data.preset,
					data.host,
					data.port,
					data.security,
					username,
					reference,
					data.fromName,
					data.fromAddress,
					data.replyTo ?? null,
					Number(passwordReset),
					now,
					p.userId,
				],
			),
			auditStatement(p, "email.configured", "email", "smtp", {
				preset: data.preset,
				host: data.host,
				port: data.port,
				security: data.security,
				passwordChanged: generated !== null,
				passwordReset: data.passwordReset ?? null,
			}),
		]);
	} catch (error) {
		if (generated) await attemptAsync(() => deleteSecretFromActiveProvider(generated));
		throw error;
	}
	if (current?.password_ref && current.password_ref !== reference) await retireSecret(current.password_ref);
	kickEmailOutbox();
	return emailStatus(p);
}

async function retireSecret(reference: string): Promise<void> {
	const removed = await attemptAsync(() => deleteSecretFromActiveProvider(reference));
	if (removed === undefined || removed === null)
		logger.warn("auth", "Previous SMTP password could not be removed from Signet Secrets", { reference });
}

export async function disableEmail(p: Principal) {
	requireEmailAdministrator(p);
	await operatorRequest({ op: "authorize-global", actor: operatorActor(p) });
	const current = await readEmailSettings();
	const now = new Date().toISOString();
	const [, cancelled] = await organizationWrite([
		statement("DELETE FROM email_settings WHERE id=1"),
		...emailOffStatements(now, [...lifecycle.sending]),
		auditStatement(p, "email.disabled", "email", "smtp"),
	]);
	if (current?.password_ref) await retireSecret(current.password_ref);
	return { configured: false, cancelledMessages: Array.isArray(cancelled) ? cancelled.length : 0 };
}

function emailOffStatements(now: string, sending: readonly string[]): DbOwnerStatement[] {
	const scope = { sending, when: { sql: "NOT EXISTS (SELECT 1 FROM email_settings WHERE id=1)", args: [] } };
	return [
		unsendableMailStatement("Not sent: email was turned off", now, scope),
		...voidPasswordResetStatements(null, "Email was turned off before this email was sent", now, scope),
	];
}

async function smtpConfig(row: EmailSettingsRow): Promise<SmtpConfig> {
	let password: string | null = null;
	if (row.password_ref) {
		const reference = row.password_ref;
		const value = await attemptAsync(() => readSecretWithin(reference));
		if (value === undefined || value === null)
			throw new EmailSendError("The SMTP password could not be read from Signet Secrets", false);
		password = value;
	}
	return {
		host: row.host,
		port: row.port,
		security: row.security,
		username: row.username,
		password,
		fromName: row.from_name,
		fromAddress: row.from_address,
		replyTo: row.reply_to,
	};
}

const testLimiter = new AuthRateLimiter(60_000, 5);
export async function sendTestEmail(p: Principal) {
	requireAdmin(p);
	if (!p.userId) throw new IdentityError(401, "missing_credential");
	const row = await readEmailSettings();
	if (!row) throw new IdentityError(409, "email_not_configured", "Set up email first");
	const user = await readUser(p.userId);
	if (!user?.email)
		throw new IdentityError(409, "email_address_missing", "Add an email address to your profile to receive the test");
	if (!testLimiter.check(p.userId).allowed) throw new IdentityError(429, "rate_limit");
	testLimiter.record(p.userId);
	const org = await readOrganization();
	const message = testEmail(org.name ?? "Signet", row.from_address, user.email);
	try {
		await sendSmtp(await smtpConfig(row), message, {
			deadlineMs: TEST_DEADLINE_MS,
			signal: lifecycle.controller.signal,
		});
	} catch (error) {
		const failure = describeSendError(error, []);
		await organizationWrite([auditStatement(p, "email.test", "email", "smtp", { reason: failure.message }, "failed")]);
		throw new IdentityError(502, "email_send_failed", failure.message);
	}
	await organizationWrite([auditStatement(p, "email.test", "email", "smtp")]);
	return { sent: true, to: user.email };
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function layout(paragraphs: readonly string[], action: { readonly label: string; readonly href: string } | null) {
	const body = paragraphs.map((text) => `<p style="margin:0 0 16px">${escapeHtml(text)}</p>`).join("");
	const button = action
		? `<p style="margin:0 0 16px"><a href="${escapeHtml(action.href)}" style="display:inline-block;padding:10px 16px;border-radius:8px;background:#2f3b47;color:#ffffff;text-decoration:none">${escapeHtml(action.label)}</a></p><p style="margin:0 0 16px;font-size:12px;color:#74818d;word-break:break-all">${escapeHtml(action.href)}</p>`
		: "";
	return `<!doctype html><html><body style="margin:0;padding:24px;background:#f5f7f9;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#27313a"><div style="max-width:520px;margin:0 auto;padding:24px;background:#fbfcfd;border:1px solid #dfe4e8;border-radius:12px">${body}${button}</div></body></html>`;
}

function roleText(role: string): string {
	return role === "admin" ? "an administrator" : role === "readonly" ? "a read-only member" : `a ${role}`;
}

export function inviteEmail(input: {
	readonly organization: string;
	readonly inviter: string;
	readonly role: string;
	readonly link: string;
	readonly expiresAt: string;
	readonly to: string;
}): OutgoingEmail {
	const expires = new Date(input.expiresAt).toUTCString();
	const paragraphs = [
		`${input.inviter} invited you to join ${input.organization} on Signet as ${roleText(input.role)}.`,
		`Open the link below to create your account. It works once and expires ${expires}.`,
		"If you weren't expecting this invitation, you can ignore this email.",
	];
	return {
		to: input.to,
		subject: `Join ${input.organization} on Signet`,
		text: `${paragraphs[0]}\n\n${paragraphs[1]}\n\n${input.link}\n\n${paragraphs[2]}\n`,
		html: layout(paragraphs.slice(0, 2), { label: "Accept invitation", href: input.link }).replace(
			"</div></body>",
			`<p style="margin:0;font-size:12px;color:#74818d">${escapeHtml(paragraphs[2] ?? "")}</p></div></body>`,
		),
	};
}

function resetSubject(org: OrganizationRow): string {
	return `Reset your ${org.name ?? "Signet"} password`;
}

export function resetEmail(input: {
	readonly organization: string;
	readonly link: string;
	readonly to: string;
}): OutgoingEmail {
	const minutes = Math.round(RESET_TOKEN_TTL_MS / 60_000);
	const paragraphs = [
		`Someone asked to reset the password for your ${input.organization} account on Signet.`,
		`Open the link below to choose a new password. It works once and expires in ${minutes} minutes. Resetting signs you out everywhere.`,
		"If you didn't ask for this, ignore this email. Your password stays the same.",
	];
	return {
		to: input.to,
		subject: `Reset your ${input.organization} password`,
		text: `${paragraphs[0]}\n\n${paragraphs[1]}\n\n${input.link}\n\n${paragraphs[2]}\n`,
		html: layout(paragraphs.slice(0, 2), { label: "Choose a new password", href: input.link }).replace(
			"</div></body>",
			`<p style="margin:0;font-size:12px;color:#74818d">${escapeHtml(paragraphs[2] ?? "")}</p></div></body>`,
		),
	};
}

function testEmail(organization: string, from: string, to: string): OutgoingEmail {
	const paragraphs = [
		`This is a test email from ${organization} on Signet.`,
		`Email is working. Invitations and password reset links will be sent from ${from}.`,
	];
	return {
		to,
		subject: `Signet test email from ${organization}`,
		text: `${paragraphs.join("\n\n")}\n`,
		html: layout(paragraphs, null),
	};
}

function outboxStatement(input: {
	readonly kind: "invite" | "password_reset";
	readonly refId: string;
	readonly recipient: string;
	readonly subject: string;
	readonly expiresAt: string;
	readonly now: string;
}): DbOwnerStatement {
	return statement(
		"INSERT INTO email_outbox (id,kind,ref_id,recipient,subject,status,attempts,next_attempt_at,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,'queued',0,?,?,?,?)",
		[
			id("eml"),
			input.kind,
			input.refId,
			input.recipient,
			input.subject,
			input.now,
			input.expiresAt,
			input.now,
			input.now,
		],
	);
}

function unheldTokenHash(): string {
	return digest(secret());
}

function cancelQueuedStatement(refId: string, reason: string, now: string): DbOwnerStatement {
	return statement(
		"UPDATE email_outbox SET status='cancelled',body_text=NULL,body_html=NULL,last_error=?,updated_at=? WHERE ref_id=? AND status='queued'",
		[reason, now, refId],
	);
}

export function inviteLinkWarning(org: OrganizationRow, origin: string): string | null {
	const published = org.public_url;
	const base = published ?? origin;
	const host = new URL(base).hostname.replace(/^\[|\]$/g, "");
	const local = !published && (loopbackHost(host) || host.endsWith(".localhost"));
	return local
		? `No public URL is set, so this link points to ${base} and only works on this machine. Set a public URL to invite people on other machines.`
		: null;
}

export function inviteLink(org: OrganizationRow, origin: string, token: string) {
	return {
		inviteUrl: organizationLink(org.public_url ?? origin, `/auth/invite/${token}`),
		linkWarning: inviteLinkWarning(org, origin),
	};
}

export type InviteEmailStatus =
	| { readonly status: "queued"; readonly to: string }
	| { readonly status: "not_sent"; readonly reason: "email_not_configured" | "no_address" | "no_public_url" };

function inviteSubject(org: OrganizationRow): string {
	return `Join ${org.name ?? "your organization"} on Signet`;
}

export async function inviteEmailStatements(input: {
	readonly inviteId: string;
	readonly email: string | null;
	readonly expiresAt: string;
	readonly organization: OrganizationRow;
	readonly now: string;
}): Promise<{ readonly statements: readonly DbOwnerStatement[]; readonly email: InviteEmailStatus }> {
	if (!input.email) return { statements: [], email: { status: "not_sent", reason: "no_address" } };
	if (!(await readEmailSettings()))
		return { statements: [], email: { status: "not_sent", reason: "email_not_configured" } };
	if (!input.organization.public_url) return { statements: [], email: { status: "not_sent", reason: "no_public_url" } };
	return {
		statements: [
			outboxStatement({
				kind: "invite",
				refId: input.inviteId,
				recipient: input.email,
				subject: inviteSubject(input.organization),
				expiresAt: input.expiresAt,
				now: input.now,
			}),
		],
		email: { status: "queued", to: input.email },
	};
}

export function cancelInviteEmailStatement(inviteId: string): DbOwnerStatement {
	return cancelQueuedStatement(
		inviteId,
		"The invitation was revoked before this email was sent",
		new Date().toISOString(),
	);
}

export async function resendInvite(p: Principal, inviteId: string, origin: string) {
	requireAdmin(p);
	const invite = await organizationQuery<{
		id: string;
		email: string | null;
		role: string;
		used_at: string | null;
		expires_at: string;
	} | null>(statement("SELECT id,email,role,used_at,expires_at FROM user_invites WHERE id=?", [inviteId], "get"));
	if (!invite) throw new IdentityError(404, "not_found");
	if (invite.used_at) throw new IdentityError(409, "invite_used", "This invitation was already accepted");
	if (!invite.email)
		throw new IdentityError(
			409,
			"invite_without_address",
			"This invitation has no email address; copy a new link instead",
		);
	if (!(await readEmailSettings())) throw new IdentityError(409, "email_not_configured", "Set up email first");
	const org = await readOrganization();
	if (!org.public_url)
		throw new IdentityError(
			409,
			"public_url_required",
			"Set a public URL (Settings > Devices > Remote access) to email invitations; copy the link instead",
		);
	const now = new Date().toISOString();
	const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();
	const prepared = await inviteEmailStatements({ inviteId, email: invite.email, expiresAt, organization: org, now });
	const token = secret();
	await organizationWrite(
		[
			{
				...statement(
					"UPDATE user_invites SET token_hash=?,mail_token_hash=NULL,expires_at=? WHERE id=? AND used_at IS NULL",
					[digest(token), expiresAt, inviteId],
				),
				requireChanges: true,
			},
			cancelQueuedStatement(inviteId, "Replaced by a newer invitation email", now),
			...prepared.statements,
			auditStatement(p, "invite.resent", "invite", inviteId),
		],
		409,
	);
	kickEmailOutbox();
	return { inviteId, ...inviteLink(org, origin, token), expiresAt, email: prepared.email };
}

interface OutboxRow {
	readonly id: string;
	readonly kind: "invite" | "password_reset";
	readonly ref_id: string;
	readonly recipient: string;
	readonly subject: string;
	readonly attempts: number;
}

async function mintedMessage(
	row: OutboxRow,
	org: OrganizationRow,
	base: string,
	now: string,
	signal: AbortSignal,
): Promise<OutgoingEmail | null> {
	const token = secret();
	const open =
		"used_at IS NULL AND expires_at>? AND EXISTS (SELECT 1 FROM email_outbox WHERE id=? AND status='queued')";
	if (row.kind === "password_reset") {
		const [minted] = await ownerWrite(
			[
				statement(
					`UPDATE password_reset_tokens SET token_hash=? WHERE id=? AND ${open} RETURNING id`,
					[digest(token), row.ref_id, now, row.id],
					"get",
				),
			],
			"email.outbox.mint",
			signal,
		);
		if (!minted) return null;
		return resetEmail({
			organization: org.name ?? "Signet",
			link: organizationLink(base, `/auth/reset/${token}`),
			to: row.recipient,
		});
	}
	const [minted] = await ownerWrite(
		[
			statement(
				`UPDATE user_invites SET mail_token_hash=? WHERE id=? AND ${open} RETURNING role,expires_at,created_by`,
				[digest(token), row.ref_id, now, row.id],
				"get",
			),
		],
		"email.outbox.mint",
		signal,
	);
	const invite = z
		.object({ role: z.string(), expires_at: z.string(), created_by: z.string().nullable() })
		.nullable()
		.parse(minted ?? null);
	if (!invite) return null;
	const inviter = invite.created_by
		? await dbOwnerQuery<{ display_name: string } | null>(
				statement("SELECT display_name FROM users WHERE id=?", [invite.created_by], "get"),
				{ operation: "email.outbox.inviter", lane: "read", deadlineMs: 10_000, signal },
			)
		: null;
	return inviteEmail({
		organization: org.name ?? "your organization",
		inviter: inviter?.display_name ?? "An administrator",
		role: invite.role,
		link: organizationLink(base, `/auth/invite/${token}`),
		expiresAt: invite.expires_at,
		to: row.recipient,
	});
}

export function retryDelayMs(attempts: number): number {
	return Math.min(30 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1));
}

export interface OutboxRunOptions {
	readonly runDeadlineMs?: number;
	readonly now?: () => number;
	readonly sendDeadlineMs?: number;
	readonly signal?: AbortSignal;
}

export interface OutboxRunResult {
	readonly sent: number;
	readonly retried: number;
	readonly failed: number;
	readonly expired: number;
}

async function ownerWrite(statements: readonly DbOwnerStatement[], operation: string, signal: AbortSignal) {
	return dbOwnerTransaction(statements, { operation, lane: "write", deadlineMs: 10_000, signal });
}

export async function drainEmailOutbox(options: OutboxRunOptions = {}): Promise<OutboxRunResult> {
	try {
		return await drainOutbox(options);
	} finally {
		lifecycle.sending.clear();
	}
}

async function drainOutbox(options: OutboxRunOptions): Promise<OutboxRunResult> {
	const now = options.now ?? Date.now;
	const signal = options.signal ?? lifecycle.controller.signal;
	const result = { sent: 0, retried: 0, failed: 0, expired: 0 };
	const iso = () => new Date(now()).toISOString();
	const [expired] = await ownerWrite(
		[
			statement(
				`UPDATE email_outbox SET status='failed',body_text=NULL,body_html=NULL,last_error=COALESCE(last_error||'; ','')||'Expired before it could be sent',updated_at=? WHERE id IN (SELECT id FROM email_outbox WHERE status='queued' AND (expires_at<=? OR NOT ${LINK_STILL_OPEN_SQL}) LIMIT 100) RETURNING id`,
				[iso(), iso(), iso(), iso()],
				"all",
			),
		],
		"email.outbox.expire",
		signal,
	);
	result.expired = Array.isArray(expired) ? expired.length : 0;
	const settings = await dbOwnerQuery<EmailSettingsRow | null>(
		statement("SELECT * FROM email_settings WHERE id=1", [], "get"),
		{ operation: "email.outbox.settings", lane: "read", deadlineMs: 10_000, signal },
	);
	if (!settings) {
		const [cancelled] = await ownerWrite(emailOffStatements(iso(), []), "email.outbox.email_off", signal);
		result.expired += Array.isArray(cancelled) ? cancelled.length : 0;
		return result;
	}
	const stored = await dbOwnerQuery<StoredOrganizationRow>(
		statement("SELECT * FROM organization WHERE id=1", [], "get"),
		{ operation: "email.outbox.organization", lane: "read", deadlineMs: 10_000, signal },
	);
	const org = organizationFromRow(stored);
	const base = org.public_url;
	if (!base) {
		const unchanged = { sql: "(SELECT public_url FROM organization WHERE id=1) IS ?", args: [stored.public_url] };
		const [cancelled] = await ownerWrite(
			[unsendableMailStatement(NO_PUBLIC_URL_MAIL, iso(), { when: unchanged })],
			"email.outbox.no_public_url",
			signal,
		);
		result.expired += Array.isArray(cancelled) ? cancelled.length : 0;
		return result;
	}
	const run = AbortSignal.any([signal, AbortSignal.timeout(options.runDeadlineMs ?? OUTBOX_RUN_MS)]);
	let config: SmtpConfig | null = null;
	while (!run.aborted) {
		const claimedAt = iso();
		const leaseUntil = new Date(now() + OUTBOX_LEASE_MS).toISOString();
		const [claimed] = await ownerWrite(
			[
				statement(
					`UPDATE email_outbox SET attempts=attempts+1,next_attempt_at=?,updated_at=? WHERE id IN (SELECT id FROM email_outbox WHERE status='queued' AND next_attempt_at<=? AND expires_at>? AND ${LINK_STILL_OPEN_SQL} ORDER BY next_attempt_at LIMIT ?) RETURNING id,kind,ref_id,recipient,subject,attempts`,
					[leaseUntil, claimedAt, claimedAt, claimedAt, claimedAt, claimedAt, OUTBOX_BATCH],
					"all",
				),
			],
			"email.outbox.claim",
			signal,
		);
		const rows: readonly OutboxRow[] = Array.isArray(claimed) ? claimed : [];
		if (rows.length === 0) break;
		const pending = new Set(rows.map((row) => row.id));
		const settle = (id: string) => {
			pending.delete(id);
			lifecycle.sending.delete(id);
		};
		for (const row of rows) {
			if (run.aborted) break;
			let failure: EmailSendError | null = null;
			let stale = false;
			lifecycle.sending.add(row.id);
			try {
				config ??= await smtpConfig(settings);
				const message = await mintedMessage(row, org, base, iso(), run);
				if (message)
					await sendSmtp(config, message, { deadlineMs: options.sendDeadlineMs ?? SEND_DEADLINE_MS, signal: run });
				else stale = true;
			} catch (error) {
				failure = describeSendError(error, [config?.password ?? null]);
			}
			const at = iso();
			if (stale) {
				result.expired++;
				await ownerWrite(
					[
						statement(
							"UPDATE email_outbox SET status='failed',body_text=NULL,body_html=NULL,last_error='The link stopped working before this email was sent',updated_at=? WHERE id=? AND status='queued'",
							[at, row.id],
						),
					],
					"email.outbox.stale",
					signal,
				);
				settle(row.id);
				continue;
			}
			if (!failure) {
				result.sent++;
				await ownerWrite(
					[
						statement(
							"UPDATE email_outbox SET status='sent',sent_at=?,updated_at=?,body_text=NULL,body_html=NULL,last_error=NULL WHERE id=? AND (status='queued' OR (status='cancelled' AND next_attempt_at=?))",
							[at, at, row.id, leaseUntil],
						),
					],
					"email.outbox.sent",
					signal.aborted ? AbortSignal.timeout(10_000) : signal,
				);
				settle(row.id);
				continue;
			}
			if (run.aborted && !failure.permanent) break;
			const final = failure.permanent || row.attempts >= OUTBOX_MAX_ATTEMPTS;
			if (final) result.failed++;
			else result.retried++;
			logger.warn("auth", final ? "Email delivery failed" : "Email delivery will be retried", {
				messageId: row.id,
				attempts: row.attempts,
				reason: failure.message,
			});
			await ownerWrite(
				[
					final
						? statement(
								"UPDATE email_outbox SET status='failed',last_error=?,updated_at=?,body_text=NULL,body_html=NULL WHERE id=? AND status='queued'",
								[failure.message, at, row.id],
							)
						: statement(
								"UPDATE email_outbox SET last_error=?,next_attempt_at=?,updated_at=? WHERE id=? AND status='queued'",
								[failure.message, new Date(now() + retryDelayMs(row.attempts)).toISOString(), at, row.id],
							),
				],
				"email.outbox.failed",
				signal,
			);
			settle(row.id);
		}
		if (pending.size > 0) {
			const at = iso();
			await attemptAsync(() =>
				ownerWrite(
					[
						statement(
							"UPDATE email_outbox SET attempts=MAX(attempts-1,0),next_attempt_at=?,updated_at=? WHERE status='queued' AND id IN (SELECT value FROM json_each(?))",
							[at, at, JSON.stringify([...pending])],
						),
					],
					"email.outbox.release",
					AbortSignal.timeout(5_000),
				),
			);
		}
		if (run.aborted || rows.length < OUTBOX_BATCH) break;
	}
	return result;
}

export async function pruneEmail(signal: AbortSignal, now = Date.now()): Promise<void> {
	const cutoff = new Date(now - OUTBOX_RETENTION_DAYS * 86400_000).toISOString();
	await ownerWrite(
		[
			statement(
				"DELETE FROM email_outbox WHERE id IN (SELECT id FROM email_outbox WHERE status IN ('sent','failed','cancelled') AND updated_at<? ORDER BY updated_at LIMIT 500)",
				[cutoff],
			),
			statement(
				"DELETE FROM password_reset_tokens WHERE id IN (SELECT id FROM password_reset_tokens WHERE expires_at<? LIMIT 500)",
				[new Date(now - 86400_000).toISOString()],
			),
		],
		"email.prune",
		signal,
	);
}

const lifecycle: {
	controller: AbortController;
	timer: ReturnType<typeof setInterval> | null;
	kick: ReturnType<typeof setTimeout> | null;
	running: Promise<void> | null;
	lastPrune: number;
	resetRunning: Promise<void> | null;
	addressLimiter: AuthRateLimiter;
	clientLimiter: AuthRateLimiter;
	readonly sending: Set<string>;
} = {
	controller: new AbortController(),
	timer: null,
	kick: null,
	running: null,
	lastPrune: 0,
	resetRunning: null,
	addressLimiter: new AuthRateLimiter(RESET_ADDRESS_WINDOW_MS, RESET_LIVE_LINKS),
	clientLimiter: new AuthRateLimiter(RESET_CLIENT_WINDOW_MS, 10),
	sending: new Set(),
};

function runOutbox(): void {
	if (lifecycle.running || lifecycle.controller.signal.aborted || !lifecycle.timer) return;
	const signal = lifecycle.controller.signal;
	lifecycle.running = (async () => {
		if (Date.now() - lifecycle.lastPrune > 3_600_000) {
			lifecycle.lastPrune = Date.now();
			await pruneEmail(signal);
		}
		await drainEmailOutbox({ signal });
	})()
		.catch((error: unknown) => {
			if (!signal.aborted)
				logger.warn("auth", "Email outbox run failed", {
					error: error instanceof Error ? error.message : String(error),
				});
		})
		.finally(() => {
			lifecycle.running = null;
		});
}

export function kickEmailOutbox(): void {
	if (!lifecycle.timer || lifecycle.kick) return;
	lifecycle.kick = setTimeout(() => {
		lifecycle.kick = null;
		if (lifecycle.running) void lifecycle.running.then(kickEmailOutbox);
		else runOutbox();
	}, 50);
	lifecycle.kick.unref?.();
}

export function startEmailRuntime(): void {
	if (lifecycle.timer) return;
	lifecycle.addressLimiter = new AuthRateLimiter(RESET_ADDRESS_WINDOW_MS, RESET_LIVE_LINKS);
	lifecycle.clientLimiter = new AuthRateLimiter(RESET_CLIENT_WINDOW_MS, 10);
	lifecycle.timer = setInterval(runOutbox, OUTBOX_INTERVAL_MS);
	lifecycle.timer.unref?.();
	kickEmailOutbox();
}

export function pauseEmailRuntime(): void {
	if (lifecycle.timer) clearInterval(lifecycle.timer);
	if (lifecycle.kick) clearTimeout(lifecycle.kick);
	lifecycle.timer = null;
	lifecycle.kick = null;
	resetQueue.length = 0;
	const stopping = lifecycle.controller;
	lifecycle.controller = new AbortController();
	stopping.abort(new Error("Email runtime stopping"));
}

export async function stopEmailRuntime(): Promise<void> {
	pauseEmailRuntime();
	await Promise.allSettled([lifecycle.running, lifecycle.resetRunning]);
}

const resetQueue: string[] = [];

async function passwordResetAvailable(): Promise<boolean> {
	const [org, settings] = await Promise.all([readOrganization(), readEmailSettings()]);
	return Boolean(
		org.claimed_at && org.public_url && org.password_login && !org.require_sso && settings?.password_reset === 1,
	);
}

export async function passwordResetOffered(org: OrganizationRow): Promise<boolean> {
	if (!org.claimed_at || !org.public_url || !org.password_login || org.require_sso) return false;
	return (await readEmailSettings())?.password_reset === 1;
}

export async function requestPasswordReset(input: unknown, client: string | null) {
	const { email } = z.object({ email: address }).strict().parse(input);
	if (!(await passwordResetAvailable()))
		throw new IdentityError(404, "password_reset_unavailable", "Password reset by email is not available");
	const clientKey = client ?? "unknown";
	if (!lifecycle.clientLimiter.check(clientKey).allowed) throw new IdentityError(429, "rate_limit");
	lifecycle.clientLimiter.record(clientKey);
	const key = email.trim().toLowerCase();
	const admitted = lifecycle.addressLimiter.check(key).allowed;
	lifecycle.addressLimiter.record(key);
	if (admitted) {
		if (resetQueue.length >= RESET_QUEUE_LIMIT || !lifecycle.timer) throw new IdentityError(503, "busy");
		resetQueue.push(key);
		processResetQueue();
	}
	return { accepted: true };
}

function processResetQueue(): void {
	if (lifecycle.resetRunning) return;
	const signal = lifecycle.controller.signal;
	lifecycle.resetRunning = (async () => {
		while (resetQueue.length > 0 && !signal.aborted) {
			const email = resetQueue.shift();
			if (!email) continue;
			await issueResetTokens(email).catch((error: unknown) => {
				if (!signal.aborted)
					logger.warn("auth", "Password reset request could not be processed", {
						error: error instanceof Error ? error.message : String(error),
					});
			});
		}
	})().finally(() => {
		lifecycle.resetRunning = null;
	});
}

export async function settleResetRequests(): Promise<void> {
	while (lifecycle.resetRunning) await lifecycle.resetRunning;
}

function retireOldestResetStatements(userId: string, now: string): DbOwnerStatement[] {
	const surplus = `SELECT id FROM password_reset_tokens WHERE user_id=? AND used_at IS NULL AND expires_at>? ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET ${RESET_LIVE_LINKS - 1}`;
	return [
		statement(
			`UPDATE email_outbox SET status='cancelled',body_text=NULL,body_html=NULL,last_error=?,updated_at=? WHERE kind='password_reset' AND status='queued' AND ref_id IN (${surplus})`,
			["Replaced by a newer password reset email", now, userId, now],
		),
		statement(`UPDATE password_reset_tokens SET used_at=? WHERE id IN (${surplus})`, [now, userId, now]),
	];
}

async function issueResetTokens(email: string): Promise<void> {
	if (!(await passwordResetAvailable())) return;
	const users = await organizationQuery<readonly { id: string; email: string }[]>(
		statement(
			`SELECT id,email FROM users WHERE ${EMAIL_MATCH_SQL} AND status='active' AND password_hash IS NOT NULL ORDER BY id LIMIT 3`,
			[email],
			"all",
		),
	);
	if (users.length === 0) return;
	const org = await readOrganization();
	const now = new Date().toISOString();
	const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS).toISOString();
	const writes: DbOwnerStatement[] = [];
	for (const user of users) {
		const tokenId = id("prt");
		writes.push(
			...retireOldestResetStatements(user.id, now),
			statement("INSERT INTO password_reset_tokens (id,user_id,token_hash,created_at,expires_at) VALUES (?,?,?,?,?)", [
				tokenId,
				user.id,
				unheldTokenHash(),
				now,
				expiresAt,
			]),
			outboxStatement({
				kind: "password_reset",
				refId: tokenId,
				recipient: user.email,
				subject: resetSubject(org),
				expiresAt,
				now,
			}),
			auditStatement(null, "user.password_reset_requested", "user", user.id, { via: "email" }),
		);
	}
	await organizationWrite(writes);
	kickEmailOutbox();
}

export async function completePasswordReset(input: unknown) {
	const data = z
		.object({ token: z.string().min(20).max(256), password: newPasswordSchema })
		.strict()
		.parse(input);
	const invalid = () =>
		new IdentityError(400, "invalid_reset_token", "This reset link is invalid or has expired. Request a new one.");
	if (!(await passwordResetAvailable())) throw invalid();
	const now = new Date().toISOString();
	const row = await organizationQuery<{ id: string; user_id: string } | null>(
		statement(
			"SELECT t.id,t.user_id FROM password_reset_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=? AND t.used_at IS NULL AND t.expires_at>? AND u.status='active' AND u.password_hash IS NOT NULL",
			[digest(data.token), now],
			"get",
		),
	);
	if (!row) throw invalid();
	const hash = await passwordHash(data.password);
	const at = new Date().toISOString();
	let results: readonly unknown[];
	try {
		results = await organizationWrite(
			[
				{
					...statement("UPDATE password_reset_tokens SET used_at=? WHERE id=? AND used_at IS NULL AND expires_at>?", [
						at,
						row.id,
						at,
					]),
					requireChanges: true,
				},
				{
					...statement(
						"UPDATE users SET password_hash=?,updated_at=? WHERE id=? AND status='active' AND password_hash IS NOT NULL",
						[hash, at, row.user_id],
					),
					requireChanges: true,
				},
				...voidPasswordResetStatements(row.user_id, "The password was reset before this email was sent", at),
				statement(
					"UPDATE auth_sessions SET revoked_at=?,revoked_reason='password_reset',refresh_retry_json='[]' WHERE user_id=? AND revoked_at IS NULL RETURNING id",
					[at, row.user_id],
					"all",
				),
				auditStatement(null, "user.password_reset", "user", row.user_id, { via: "email" }),
			],
			401,
		);
	} catch (error) {
		if (error instanceof IdentityError && error.status === 401) throw invalid();
		throw error;
	}
	const revoked = results[4];
	return { reset: true, revokedSessions: Array.isArray(revoked) ? revoked.length : 0 };
}
