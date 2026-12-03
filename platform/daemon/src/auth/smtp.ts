import { attemptAsync } from "@signet/core";
import { createTransport } from "nodemailer";

export const EMAIL_SECURITY = ["tls", "starttls", "none"] as const;
export type EmailSecurity = (typeof EMAIL_SECURITY)[number];

export const EMAIL_PRESET_IDS = ["resend", "postmark", "ses", "mailgun", "google", "fastmail", "other"] as const;

export interface EmailPreset {
	readonly id: (typeof EMAIL_PRESET_IDS)[number];
	readonly label: string;
	readonly host: string;
	readonly port: number;
	readonly security: EmailSecurity;
	readonly username: string | null;
	readonly passwordLabel: string;
	readonly hint: string;
	readonly docsUrl: string | null;
}

export const EMAIL_PRESETS: readonly EmailPreset[] = [
	{
		id: "resend",
		label: "Resend",
		host: "smtp.resend.com",
		port: 465,
		security: "tls",
		username: "resend",
		passwordLabel: "API key",
		hint: "Use an API key with sending access. The username is always resend.",
		docsUrl: "https://resend.com/docs/send-with-smtp",
	},
	{
		id: "postmark",
		label: "Postmark",
		host: "smtp.postmarkapp.com",
		port: 587,
		security: "starttls",
		username: null,
		passwordLabel: "Server API token",
		hint: "Use your server API token as both the username and the password.",
		docsUrl: "https://postmarkapp.com/developer/user-guide/send-email-with-smtp",
	},
	{
		id: "ses",
		label: "Amazon SES",
		host: "email-smtp.us-east-1.amazonaws.com",
		port: 587,
		security: "starttls",
		username: null,
		passwordLabel: "SMTP password",
		hint: "Change the region in the host to match your SES region. Use SMTP credentials, not your AWS access keys.",
		docsUrl: "https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html",
	},
	{
		id: "mailgun",
		label: "Mailgun",
		host: "smtp.mailgun.org",
		port: 587,
		security: "starttls",
		username: null,
		passwordLabel: "SMTP password",
		hint: "Use the SMTP login for your sending domain. EU domains use smtp.eu.mailgun.org.",
		docsUrl: "https://documentation.mailgun.com/docs/mailgun/user-manual/sending-messages/send-smtp",
	},
	{
		id: "google",
		label: "Gmail / Google Workspace",
		host: "smtp.gmail.com",
		port: 465,
		security: "tls",
		username: null,
		passwordLabel: "App password",
		hint: "Use your full address as the username and an app password, not your account password.",
		docsUrl: "https://support.google.com/accounts/answer/185833",
	},
	{
		id: "fastmail",
		label: "Fastmail",
		host: "smtp.fastmail.com",
		port: 465,
		security: "tls",
		username: null,
		passwordLabel: "App password",
		hint: "Use your full address as the username and an app password with SMTP access.",
		docsUrl: "https://www.fastmail.help/hc/en-us/articles/1500000278342",
	},
	{
		id: "other",
		label: "Other SMTP",
		host: "",
		port: 587,
		security: "starttls",
		username: null,
		passwordLabel: "Password",
		hint: "Any SMTP server. Unencrypted delivery is only allowed to a server on this machine.",
		docsUrl: null,
	},
];

export interface SmtpConfig {
	readonly host: string;
	readonly port: number;
	readonly security: EmailSecurity;
	readonly username: string | null;
	readonly password: string | null;
	readonly fromName: string;
	readonly fromAddress: string;
	readonly replyTo: string | null;
}

export interface OutgoingEmail {
	readonly to: string;
	readonly subject: string;
	readonly text: string;
	readonly html: string;
}

export class EmailSendError extends Error {
	constructor(
		message: string,
		readonly permanent: boolean,
	) {
		super(message);
		this.name = "EmailSendError";
	}
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
export function loopbackHost(host: string): boolean {
	return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

const PERMANENT_CODES = new Set(["EAUTH", "EENVELOPE", "EMESSAGE", "ETLS", "EDNS"]);

function field(error: unknown, key: string): unknown {
	return typeof error === "object" && error !== null ? Reflect.get(error, key) : undefined;
}

export function describeSendError(error: unknown, secrets: readonly (string | null)[]): EmailSendError {
	if (error instanceof EmailSendError) return error;
	const code = field(error, "code");
	const responseCode = field(error, "responseCode");
	const raw = error instanceof Error ? error.message : String(error);
	let message = raw.replace(/\s+/g, " ").trim().slice(0, 300);
	for (const secret of secrets) if (secret && secret.length >= 4) message = message.replaceAll(secret, "[redacted]");
	const prefix = typeof code === "string" ? code : "ESEND";
	const permanent =
		typeof responseCode === "number"
			? responseCode >= 500 && responseCode < 600
			: typeof code === "string" && PERMANENT_CODES.has(code);
	return new EmailSendError(
		`${prefix}${typeof responseCode === "number" ? ` ${responseCode}` : ""}: ${message}`,
		permanent,
	);
}

export async function sendSmtp(
	config: SmtpConfig,
	message: OutgoingEmail,
	options: { readonly deadlineMs: number; readonly signal?: AbortSignal },
): Promise<{ readonly messageId: string | null }> {
	if (config.security === "none" && !loopbackHost(config.host))
		throw new EmailSendError("Unencrypted SMTP is only allowed to a server on this machine", true);
	options.signal?.throwIfAborted();
	const transport = createTransport({
		host: config.host,
		port: config.port,
		secure: config.security === "tls",
		requireTLS: config.security === "starttls",
		ignoreTLS: config.security === "none",
		auth: config.username ? { user: config.username, pass: config.password ?? "" } : undefined,
		connectionTimeout: Math.min(options.deadlineMs, 15_000),
		greetingTimeout: Math.min(options.deadlineMs, 15_000),
		socketTimeout: options.deadlineMs,
		disableFileAccess: true,
		disableUrlAccess: true,
		logger: false,
		debug: false,
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		const stopped = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(
				() =>
					reject(new EmailSendError(`ETIMEDOUT: no answer within ${Math.round(options.deadlineMs / 1000)}s`, false)),
				options.deadlineMs,
			);
			onAbort = () => reject(new EmailSendError("ECANCELLED: the daemon is stopping", false));
			options.signal?.addEventListener("abort", onAbort, { once: true });
		});
		const sending = transport.sendMail({
			from: { name: config.fromName, address: config.fromAddress },
			...(config.replyTo ? { replyTo: config.replyTo } : {}),
			to: message.to,
			subject: message.subject,
			text: message.text,
			html: message.html,
			headers: { "Auto-Submitted": "auto-generated" },
		});
		void attemptAsync(() => sending);
		const info = await Promise.race([sending, stopped]);
		const messageId = field(info, "messageId");
		return { messageId: typeof messageId === "string" ? messageId : null };
	} catch (error) {
		throw describeSendError(error, [config.password]);
	} finally {
		if (timer) clearTimeout(timer);
		if (onAbort) options.signal?.removeEventListener("abort", onAbort);
		transport.close();
	}
}
