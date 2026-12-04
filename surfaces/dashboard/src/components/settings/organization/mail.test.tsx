import { expect, test } from "bun:test";
import { emailStatusLine, type EmailStatus, smtpPasswordRequired } from "./mail";
import { inviteEmailMessage, inviteEmailState } from "./people";

const status = (configured: boolean, queued = 0, failedLastWeek = 0): EmailStatus => ({
	configured,
	presets: [],
	publicUrl: null,
	outbox: { queued, failedLastWeek },
	settings: configured
		? {
				preset: "resend",
				host: "smtp.resend.com",
				port: 465,
				security: "tls",
				username: "resend",
				passwordSet: true,
				fromName: "Acme",
				fromAddress: "signet@acme.test",
				replyTo: null,
				passwordReset: true,
			}
		: null,
});

test("email status says what happened, including queued and failed mail", () => {
	expect(emailStatusLine(status(false))).toBe("Not set up. Invitations are shared as links you copy.");
	expect(emailStatusLine(status(true))).toBe("Sending from signet@acme.test");
	expect(emailStatusLine(status(true, 2, 1))).toBe("Sending from signet@acme.test · 2 queued · 1 failed this week");
});

test("the stored password is kept only while the server stays the same", () => {
	const current = status(true).settings;
	const same = { host: "smtp.resend.com", port: 465, security: "tls", username: "resend" };
	expect(smtpPasswordRequired(current, same)).toBe(false);
	expect(smtpPasswordRequired(current, { ...same, host: "SMTP.resend.com " })).toBe(false);
	expect(smtpPasswordRequired({ ...current, host: "::1" }, { ...same, host: "[::1]" })).toBe(false);
	for (const change of [{ host: "smtp.evil.test" }, { port: 587 }, { security: "starttls" }, { username: "other" }])
		expect(smtpPasswordRequired(current, { ...same, ...change })).toBe(true);
	expect(smtpPasswordRequired(current, { ...same, host: "relay.local", username: "" })).toBe(false);
	expect(smtpPasswordRequired(null, same)).toBe(true);
});

test("invitation email state is honest about queued, retrying, sent and failed mail", () => {
	expect(inviteEmailMessage({ status: "queued", to: "bob@acme.test" })).toContain("Email queued to bob@acme.test");
	expect(inviteEmailMessage({ status: "not_sent", reason: "email_not_configured" })).toContain("Email isn't set up");
	expect(inviteEmailMessage({ status: "not_sent", reason: "no_public_url" })).toBe(
		"Invitation created. Email not sent: set a public URL (Settings > Devices > Remote access). Send this link yourself.",
	);
	const row = { email: "bob@acme.test" };
	expect(inviteEmailState({ ...row, email_status: "sent", email_error: null })).toBe("Email sent");
	expect(inviteEmailState({ ...row, email_status: "queued", email_error: null })).toBe("Email queued");
	expect(inviteEmailState({ ...row, email_status: "queued", email_error: "451 busy" })).toBe(
		"Email retrying: 451 busy",
	);
	expect(inviteEmailState({ ...row, email_status: "failed", email_error: "550 rejected" })).toBe(
		"Email failed: 550 rejected",
	);
	expect(inviteEmailState({ email: null, email_status: null, email_error: null })).toBeNull();
	expect(inviteEmailState({ ...row, email_status: "cancelled", email_error: "Not sent: email was turned off" })).toBe(
		"Not sent: email was turned off",
	);
	expect(
		inviteEmailState({
			...row,
			email_status: "cancelled",
			email_error: "Email was turned off before this message was sent",
		}),
	).toBe("Not sent: Email was turned off before this message was sent");
});
