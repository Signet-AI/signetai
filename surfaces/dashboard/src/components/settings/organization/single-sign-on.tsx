import { useEffect, useRef, useState } from "react";
import { StatusLabel } from "@/components/dashboard/heading";
import { SettingRow, SettingsGroup } from "@/components/settings/controls";
import { DialogActions, FormDialog } from "@/components/settings/form-dialog";
import { ErrorLine } from "@/components/settings/rows";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { getJSONResult } from "@/lib/api";
import { getDesktopBridge } from "@/lib/desktop";

export interface SingleSignOnProfile {
	readonly identityProvider: { readonly kind: string; readonly issuer: string } | null;
	readonly passwordSet: boolean;
	readonly singleSignOn: {
		readonly status: "unavailable" | "unlinked" | "linked" | "other_provider";
		readonly canUnlink: boolean;
	};
}

export function readSingleSignOn({
	identityProvider,
	passwordSet = false,
	singleSignOn = { status: "unavailable", canUnlink: false },
}: Pick<SingleSignOnProfile, "identityProvider"> & Partial<SingleSignOnProfile>): SingleSignOnProfile {
	return { identityProvider, passwordSet, singleSignOn };
}

const LINK_ERRORS: Readonly<Record<string, string>> = {
	link_expired: "That attempt expired or was started in another session. Nothing was linked. Start again here.",
	identity_in_use:
		"That single sign-on identity belongs to another account, so nothing was linked. Link a different identity. If the other account is yours and you can't use it, ask an administrator.",
	already_linked: "Your account is already linked to an identity. Unlink it before you link another.",
	email_unverified: "Your identity provider has not verified your email address. Verify it there, then link again.",
	email_domain_not_allowed:
		"The email domain of that identity can't sign in to this organization. Use an identity with an allowed domain.",
};
const NO_ANSWER = "The answer from Signet did not arrive. Check the status shown here before you try again.";
const ANSWER_MS = 30_000;
const LINK_FAILED =
	"The sign-in at your identity provider was not completed, so nothing was linked. Try again, or ask an administrator to check the single sign-on settings.";

function returnOrigin(authorizeUrl: string): string | null {
	const callback = new URL(authorizeUrl).searchParams.get("redirect_uri");
	return callback && new URL(callback).origin;
}

export function SingleSignOnGroup({
	profile,
	outcome,
	error,
	onError,
	onStart,
	onChanged,
	navigate = (url) => location.assign(url),
}: {
	readonly profile: SingleSignOnProfile;
	readonly outcome: string | null;
	readonly error: string | null;
	readonly onError: (error: string | null) => void;
	readonly onStart: () => void;
	readonly onChanged: () => void;
	readonly navigate?: (url: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const request = useRef<AbortController | null>(null);
	useEffect(() => () => request.current?.abort(), []);
	useEffect(() => {
		const restore = (event: PageTransitionEvent) => {
			if (!event.persisted) return;
			request.current?.abort();
			request.current = null;
			setBusy(false);
			setOpen(false);
			onError(null);
			onChanged();
		};
		window.addEventListener("pageshow", restore);
		return () => window.removeEventListener("pageshow", restore);
	}, [onChanged, onError]);
	const { status, canUnlink } = profile.singleSignOn;
	if (status === "unavailable" || (!profile.passwordSet && status !== "other_provider")) return null;
	const linking = status === "unlinked";
	const desktop = Boolean(getDesktopBridge());
	const start = () => {
		setPassword("");
		onError(null);
		setOpen(true);
		onStart();
	};
	const close = () => {
		setOpen(false);
		onError(null);
	};
	const submit = async () => {
		if (request.current) return;
		const abort = new AbortController();
		request.current = abort;
		setBusy(true);
		onError(null);
		const response = await getJSONResult<{ url?: string }>(`/api/auth/identity/${linking ? "link" : "unlink"}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ password }),
			signal: AbortSignal.any([abort.signal, AbortSignal.timeout(ANSWER_MS)]),
		});
		if (abort.signal.aborted) return;
		const home = response.data?.url ? returnOrigin(response.data.url) : null;
		if (response.data?.url && home === location.origin) {
			navigate(response.data.url);
			return;
		}
		request.current = null;
		setBusy(false);
		if (home) {
			onError(`Your identity provider returns to ${home}. Sign in to Signet there, then link your identity.`);
			return;
		}
		if (!response.data) {
			onError((response.status && response.error) || NO_ANSWER);
			if (response.status && response.status !== 409) return;
		}
		setOpen(false);
		onChanged();
	};
	return (
		<SettingsGroup title="Single sign-on">
			{linking ? (
				<SettingRow
					title="Your identity"
					desc={
						desktop
							? "Not linked. Open Signet in your browser to link it."
							: "Not linked. Link it to sign in to this account through your identity provider."
					}
				>
					{!desktop && (
						<Button size="compact" onClick={start}>
							Link…
						</Button>
					)}
				</SettingRow>
			) : (
				<SettingRow
					title="Your identity"
					desc={
						status === "other_provider"
							? `Linked at ${profile.identityProvider?.issuer}, which this organization no longer uses. ${
									canUnlink
										? "Unlink it, then link your current identity."
										: profile.passwordSet
											? "You can unlink it while password sign-in is on and Require single sign-on is off."
											: "This account has no password, so it can't be linked again. Before your session ends, ask an administrator to clear this account's email address and send you a new invitation. You then join as a new account."
								}`
							: canUnlink
								? `Linked at ${profile.identityProvider?.issuer}.`
								: `Linked at ${profile.identityProvider?.issuer}. You can unlink it while password sign-in is on and Require single sign-on is off.`
					}
				>
					{canUnlink && !desktop ? (
						<Button size="compact" variant="outline" onClick={start}>
							Unlink…
						</Button>
					) : (
						<StatusLabel tone={status === "linked" ? "ok" : "warn"}>
							{status === "linked" ? "Linked" : "Not in use"}
						</StatusLabel>
					)}
				</SettingRow>
			)}
			{outcome === "linked" && status === "linked" ? (
				<p role="status" className="m-0 text-small text-[var(--home-secondary)]">
					Your identity is linked. You can sign in with it now.
				</p>
			) : (
				<ErrorLine
					error={
						open ? null : (error ?? (outcome && outcome !== "linked" ? (LINK_ERRORS[outcome] ?? LINK_FAILED) : null))
					}
				/>
			)}
			<FormDialog
				open={open}
				title={linking ? "Link single sign-on" : "Unlink single sign-on"}
				onClose={close}
				busy={busy}
				onSubmit={() => void submit()}
				footer={
					<DialogActions
						onCancel={close}
						busy={busy}
						disabled={!password}
						destructive={!linking}
						submit={linking ? (busy ? "Continuing…" : "Continue to your provider") : busy ? "Unlinking…" : "Unlink"}
					/>
				}
			>
				<p className="m-0 settings-row-description">
					{linking
						? "Confirm your password, then sign in at your identity provider. The identity you sign in with there is linked to this account."
						: "Afterwards you sign in with your password. You leave the teams your identity provider manages."}
				</p>
				<Field label="Password" htmlFor="identity-password">
					<Input
						id="identity-password"
						type="password"
						autoComplete="current-password"
						value={password}
						autoFocus
						required
						onChange={(event) => setPassword(event.target.value)}
					/>
				</Field>
				<ErrorLine error={error} />
			</FormDialog>
		</SettingsGroup>
	);
}
