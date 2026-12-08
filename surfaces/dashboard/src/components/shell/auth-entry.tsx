import { usernameProblem } from "@signet/core/username";
import { attempt } from "@signet/core/attempt";
import { type FormEvent, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/shell/panel";
import { getJSONResult } from "@/lib/api";
import {
	refreshSession,
	useWhoami,
	confirmDashboardHandoff,
	cancelDashboardHandoff,
	type DashboardHandoffConfirmation,
	type SignInProvider,
} from "@/lib/session";
import {
	AUTH_PRIMARY,
	AuthCard,
	AuthInput,
	AuthLink,
	AuthMessage,
	AuthScreen,
	DisplayNameInput,
	organizationContext,
	UsernameInput,
} from "./auth-card";
import { usePanelQuery } from "@/lib/use-panel-query";

export function authEntryKind(path: string, mode: string): "claim" | "invite" | "device" | "reset" | null {
	if (mode !== "team") return null;
	if (path === "/auth/setup" || path === "/auth/claim") return "claim";
	if (path === "/auth/invite" || path.startsWith("/auth/invite/")) return "invite";
	if (path === "/auth/reset" || path.startsWith("/auth/reset/")) return "reset";
	return path === "/auth/device" ? "device" : null;
}

export function DashboardHandoffPage({ handoff }: { readonly handoff: DashboardHandoffConfirmation }) {
	const whoami = useWhoami();
	return (
		<AuthScreen>
			<AuthCard
				title={`Continue as ${handoff.userName}?`}
				description="Review this sign-in link before continuing. No session changes until you choose Continue."
				context={organizationContext(handoff.organizationName, handoff.instance)}
			>
				{whoami && whoami.user.id !== handoff.userId && (
					<AuthMessage tone="error">
						You are currently signed in as {whoami.user.displayName}. Continuing replaces this browser session. Confirm
						only if you intended to switch accounts.
					</AuthMessage>
				)}
				{handoff.error && <AuthMessage tone="error">{handoff.error}</AuthMessage>}
				<div className="flex flex-col gap-2">
					<Button className={AUTH_PRIMARY} disabled={handoff.busy} onClick={() => void confirmDashboardHandoff()}>
						{handoff.busy ? "Continuing…" : "Continue"}
					</Button>
					<Button variant="ghost" className={AUTH_PRIMARY} disabled={handoff.busy} onClick={cancelDashboardHandoff}>
						Cancel
					</Button>
				</div>
			</AuthCard>
		</AuthScreen>
	);
}

type DeviceDecision = { readonly client: "cli" | "desktop"; readonly decision: "approve" | "deny" };

export function DeviceApprovalResult({ client, decision }: DeviceDecision) {
	return (
		<div className="flex flex-col gap-4">
			<AuthMessage tone="status">
				{decision === "approve" ? "Sign-in approved. Return to your device." : "Sign-in denied. No access was granted."}
			</AuthMessage>
			{client === "desktop" && decision === "approve" && (
				<Button asChild className={AUTH_PRIMARY}>
					<a href="signet://auth/complete">Return to Signet</a>
				</Button>
			)}
		</div>
	);
}

export function DeviceApprovalPage() {
	const whoami = useWhoami();
	const [code, setCode] = useState(() => new URLSearchParams(location.search).get("user_code") ?? "");
	const [lookup, setLookup] = useState("");
	const [done, setDone] = useState<DeviceDecision | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const { result, refresh } = usePanelQuery<{
		client: "cli" | "desktop";
		deviceName: string;
		platform: string | null;
		createdAt: string;
	}>(lookup ? `/api/auth/device/${encodeURIComponent(lookup)}` : null);
	const decide = async (decision: "approve" | "deny") => {
		const client = result?.data?.client;
		if (!client) return;
		setBusy(true);
		setError(null);
		const response = await getJSONResult<{ ok: boolean }>("/api/auth/device/approve", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userCode: lookup, decision }),
		});
		setBusy(false);
		if (response.error) setError(response.error);
		else setDone({ client, decision });
	};
	return (
		<AuthScreen>
			<AuthCard
				title="Approve device sign-in"
				description="Only approve a code from a device you are signing in on."
				context={organizationContext(whoami?.organization.name)}
			>
				{done ? (
					<DeviceApprovalResult {...done} />
				) : lookup ? (
					<Panel result={result} onRetry={refresh}>
						{(device) => (
							<div className="flex flex-col gap-4">
								<dl className="m-0 flex flex-col divide-y border-y text-body">
									<div className="flex items-baseline justify-between gap-4 py-2.5">
										<dt className="text-muted-foreground">Device</dt>
										<dd className="m-0 truncate font-medium">{device.deviceName}</dd>
									</div>
									<div className="flex items-baseline justify-between gap-4 py-2.5">
										<dt className="text-muted-foreground">Client</dt>
										<dd className="m-0">{device.client}</dd>
									</div>
									<div className="flex items-baseline justify-between gap-4 py-2.5">
										<dt className="text-muted-foreground">Platform</dt>
										<dd className="m-0">{device.platform ?? "Unavailable"}</dd>
									</div>
									<div className="flex items-baseline justify-between gap-4 py-2.5">
										<dt className="text-muted-foreground">Requested</dt>
										<dd className="m-0">{new Date(device.createdAt).toLocaleString()}</dd>
									</div>
								</dl>
								<p className="m-0 text-small text-muted-foreground">
									Requested by a device calling itself {device.deviceName}. The client, device name, and platform are
									self-declared, not verified by Signet.
								</p>
								{error && <AuthMessage tone="error">{error}</AuthMessage>}
								<div className="flex flex-col gap-2">
									<Button className={AUTH_PRIMARY} disabled={busy} onClick={() => void decide("approve")}>
										Approve
									</Button>
									<Button variant="ghost" className={AUTH_PRIMARY} disabled={busy} onClick={() => void decide("deny")}>
										Deny
									</Button>
								</div>
							</div>
						)}
					</Panel>
				) : (
					<form
						className="flex flex-col gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							setLookup(code.trim().toUpperCase());
							refresh();
						}}
					>
						<AuthInput
							id="auth-user-code"
							name="userCode"
							label="Code from your terminal"
							autoComplete="off"
							spellCheck={false}
							value={code}
							onChange={(event) => setCode(event.target.value)}
							required
						/>
						{error && <AuthMessage tone="error">{error}</AuthMessage>}
						<Button type="submit" className={AUTH_PRIMARY}>
							Review device
						</Button>
					</form>
				)}
			</AuthCard>
		</AuthScreen>
	);
}

export function ClaimPage() {
	const [token, setToken] = useState("");
	const [organizationName, setOrganizationName] = useState("");
	const [username, setUsername] = useState("");
	const [displayName, setDisplayName] = useState("");
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		let active = true;
		void getJSONResult<{ suggestedUsername?: string; suggestedDisplayName?: string }>("/api/auth/methods").then(
			(result) => {
				if (!active || !result.data) return;
				const suggestion = result.data;
				setUsername((current) => current || suggestion.suggestedUsername || "");
				setDisplayName((current) => current || suggestion.suggestedDisplayName || "");
			},
		);
		return () => {
			active = false;
		};
	}, []);
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (usernameProblem(username.trim())) return;
		setBusy(true);
		setError(null);
		const response = await getJSONResult("/api/org/claim", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				setupToken: token,
				organizationName,
				admin: { username: username.trim(), displayName, ...(email ? { email } : {}), password },
			}),
		});
		if (response.error) {
			setBusy(false);
			setError(response.error);
			return;
		}
		setToken("");
		setPassword("");
		history.replaceState(null, "", "/");
		await refreshSession();
	};
	return (
		<AuthScreen footer={<AuthLink href="/">Sign in instead</AuthLink>}>
			<AuthCard
				title="Create your organization"
				description="Enter the setup token printed by your server, then create the first administrator."
			>
				<form className="flex flex-col gap-4" onSubmit={submit}>
					<AuthInput
						id="auth-setupToken"
						name="setupToken"
						label="Setup token"
						type="password"
						autoComplete="off"
						value={token}
						onChange={(event) => setToken(event.target.value)}
						required
					/>
					<AuthInput
						id="auth-organizationName"
						name="organizationName"
						label="Organization name"
						autoComplete="organization"
						value={organizationName}
						onChange={(event) => setOrganizationName(event.target.value)}
						required
					/>
					<div className="grid gap-4 sm:grid-cols-2">
						<UsernameInput
							id="auth-username"
							name="username"
							value={username}
							onChange={(event) => setUsername(event.target.value)}
							required
						/>
						<DisplayNameInput
							id="auth-displayName"
							name="displayName"
							value={displayName}
							onChange={(event) => setDisplayName(event.target.value)}
							required
						/>
					</div>
					<AuthInput
						id="auth-email"
						name="email"
						label="Email"
						type="email"
						autoComplete="email"
						value={email}
						onChange={(event) => setEmail(event.target.value)}
					/>
					<AuthInput
						id="auth-password"
						name="password"
						label="Password"
						type="password"
						autoComplete="new-password"
						value={password}
						onChange={(event) => setPassword(event.target.value)}
						required
					/>
					{error && <AuthMessage tone="error">{error}</AuthMessage>}
					<Button type="submit" disabled={busy} className={`mt-1 ${AUTH_PRIMARY}`}>
						{busy ? "Creating…" : "Create organization"}
					</Button>
				</form>
			</AuthCard>
		</AuthScreen>
	);
}

export function invitationContinuationHref(path: string, origin: string): string | null {
	if (!path.startsWith("/api/auth/sso/start?")) return null;
	const url = attempt(() => new URL(path, origin));
	if (
		!url ||
		url.origin !== origin ||
		url.pathname !== "/api/auth/sso/start" ||
		url.hash ||
		url.username ||
		url.password ||
		Array.from(url.searchParams.keys()).length !== 1 ||
		!url.searchParams.get("continuation")
	)
		return null;
	return path;
}

export function invitationSsoProvider(providers: readonly SignInProvider[]): SignInProvider | undefined {
	return providers.find((provider) => provider.enabled && provider.type !== "password");
}

async function lookupInvitation(
	token: string,
): Promise<{ readonly organization: string; readonly role: string } | { readonly error: string }> {
	const response = await getJSONResult<{ organization: { name: string }; role: string }>("/api/auth/invites/lookup", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ token }),
	});
	if (response.error || !response.data) return { error: response.error ?? "Invitation unavailable." };
	return { organization: response.data.organization.name, role: response.data.role };
}

export function InvitationPage({ providers = [] }: { readonly providers?: readonly SignInProvider[] }) {
	const [token, setToken] = useState(() => {
		const value = location.pathname.startsWith("/auth/invite/") ? location.pathname.slice("/auth/invite/".length) : "";
		if (value) history.replaceState(null, "", "/auth/invite");
		return value;
	});
	const [username, setUsername] = useState("");
	const [usernameTaken, setUsernameTaken] = useState<string | null>(null);
	const [displayName, setDisplayName] = useState("");
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [invitation, setInvitation] = useState<{ organization: string; role: string } | null>(null);
	const [initialToken] = useState(token);
	const sso = invitationSsoProvider(providers);
	useEffect(() => {
		if (!initialToken) return;
		let active = true;
		setBusy(true);
		void lookupInvitation(initialToken).then((result) => {
			if (!active) return;
			setBusy(false);
			if ("error" in result) setError(result.error);
			else setInvitation(result);
		});
		return () => {
			active = false;
		};
	}, [initialToken]);
	const review = async () => {
		setBusy(true);
		setError(null);
		const result = await lookupInvitation(token);
		setBusy(false);
		if ("error" in result) setError(result.error);
		else setInvitation(result);
	};
	const accept = async (withSso: boolean) => {
		setBusy(true);
		setError(null);
		setUsernameTaken(null);
		const response = await getJSONResult<{ ssoStartPath?: string }>("/api/auth/invites/accept", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token, username: username.trim(), displayName, ...(!withSso ? { password } : {}) }),
		});
		if (response.error) {
			setBusy(false);
			if (response.reason === "username_taken") setUsernameTaken(response.error);
			else setError(response.error);
			return;
		}
		if (response.data?.ssoStartPath) {
			const path = invitationContinuationHref(response.data.ssoStartPath, location.origin);
			if (!path) {
				setBusy(false);
				setError("The instance returned an unsafe SSO continuation. Request a new invitation.");
				return;
			}
			setToken("");
			setPassword("");
			location.assign(path);
			return;
		}
		setToken("");
		setPassword("");
		history.replaceState(null, "", "/");
		await refreshSession();
	};
	if (!invitation)
		return (
			<AuthScreen footer={<AuthLink href="/">Sign in instead</AuthLink>}>
				<AuthCard
					title="Accept invitation"
					description="Paste your invitation token. It is sent in a request body, never saved in your browser."
				>
					<form
						className="flex flex-col gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							void review();
						}}
					>
						<AuthInput
							id="auth-inviteToken"
							name="inviteToken"
							label="Invitation token"
							type="password"
							autoComplete="off"
							value={token}
							onChange={(event) => setToken(event.target.value)}
							required
						/>
						{error && <AuthMessage tone="error">{error}</AuthMessage>}
						<Button type="submit" disabled={busy} className={`mt-1 ${AUTH_PRIMARY}`}>
							{busy ? "Checking…" : "Review invitation"}
						</Button>
					</form>
				</AuthCard>
			</AuthScreen>
		);
	return (
		<AuthScreen footer={<AuthLink href="/">Sign in instead</AuthLink>}>
			<AuthCard
				title={`Join ${invitation.organization}`}
				description={`You're invited as ${invitation.role === "admin" ? "an administrator" : `a ${invitation.role}`}. Create your account to continue.`}
				context={organizationContext(invitation.organization)}
			>
				<form
					className="flex flex-col gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						void accept(false);
					}}
				>
					<div className="grid gap-4 sm:grid-cols-2">
						<UsernameInput
							id="auth-username"
							name="username"
							value={username}
							conflict={usernameTaken}
							onChange={(event) => {
								setUsername(event.target.value);
								setUsernameTaken(null);
							}}
							required
						/>
						<DisplayNameInput
							id="auth-displayName"
							name="displayName"
							value={displayName}
							onChange={(event) => setDisplayName(event.target.value)}
							required
						/>
					</div>
					<AuthInput
						id="auth-password"
						name="password"
						label="Choose a password"
						type="password"
						autoComplete="new-password"
						value={password}
						onChange={(event) => setPassword(event.target.value)}
						required
					/>
					{error && <AuthMessage tone="error">{error}</AuthMessage>}
					<Button type="submit" disabled={busy} className={`mt-1 ${AUTH_PRIMARY}`}>
						{busy ? "Joining…" : "Accept invitation"}
					</Button>
					{sso && (
						<Button
							type="button"
							variant="outline"
							className={AUTH_PRIMARY}
							disabled={busy || Boolean(usernameProblem(username.trim())) || !displayName.trim()}
							onClick={() => void accept(true)}
						>
							{sso.label ?? "Continue with SSO"}
						</Button>
					)}
				</form>
			</AuthCard>
		</AuthScreen>
	);
}

export function ResetPasswordPage() {
	const [token] = useState(() => {
		const value = location.pathname.startsWith("/auth/reset/") ? location.pathname.slice("/auth/reset/".length) : "";
		history.replaceState(null, "", "/auth/reset");
		return value;
	});
	const [password, setPassword] = useState("");
	const [repeat, setRepeat] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState<number | null>(null);
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (password !== repeat) {
			setError("The passwords don't match.");
			return;
		}
		setBusy(true);
		setError(null);
		const response = await getJSONResult<{ reset: boolean; revokedSessions: number }>(
			"/api/auth/password-reset/complete",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token, password }),
			},
		);
		setBusy(false);
		setPassword("");
		setRepeat("");
		if (response.data?.reset) setDone(response.data.revokedSessions);
		else setError(response.error ?? "This reset link is invalid or has expired. Request a new one.");
	};
	if (done !== null)
		return (
			<AuthScreen>
				<AuthCard title="Password changed" description="You're signed out everywhere. Sign in with your new password.">
					<Button asChild className={AUTH_PRIMARY}>
						<a href="/">Sign in</a>
					</Button>
				</AuthCard>
			</AuthScreen>
		);
	return (
		<AuthScreen footer={<AuthLink href="/">Back to sign in</AuthLink>}>
			<AuthCard
				title="Choose a new password"
				description="At least 12 characters. Changing it signs you out on every device."
			>
				{token ? (
					<form className="flex flex-col gap-4" onSubmit={submit} aria-label="Choose a new password">
						<AuthInput
							id="auth-new-password"
							name="password"
							label="New password"
							type="password"
							autoComplete="new-password"
							minLength={12}
							value={password}
							onChange={(event) => setPassword(event.target.value)}
							required
							autoFocus
						/>
						<AuthInput
							id="auth-repeat-password"
							name="repeat"
							label="Repeat it"
							type="password"
							autoComplete="new-password"
							minLength={12}
							value={repeat}
							onChange={(event) => setRepeat(event.target.value)}
							required
						/>
						{error && <AuthMessage tone="error">{error}</AuthMessage>}
						<Button type="submit" disabled={busy} className={`mt-1 ${AUTH_PRIMARY}`}>
							{busy ? "Saving…" : "Change password"}
						</Button>
					</form>
				) : (
					<AuthMessage tone="error">This reset link is incomplete. Open the link from your email again.</AuthMessage>
				)}
			</AuthCard>
		</AuthScreen>
	);
}
