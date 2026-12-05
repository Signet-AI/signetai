import { type FormEvent, useEffect, useState } from "react";
import { toast } from "sonner";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import {
	AUTH_PRIMARY,
	AuthCard,
	AuthInput,
	AuthLink,
	AuthMessage,
	AuthScreen,
	organizationContext,
	UsernameInput,
} from "./auth-card";
import {
	type Session,
	type SignInResult,
	cancelRenewal,
	requestRenewal,
	signInWithKey,
	signInWithPassword,
	signOut,
} from "@/lib/session";
import { ACCOUNT_SETTINGS_LINKS } from "@/lib/settings-navigation";
import { getJSONResult } from "@/lib/api";

type SignedOut = Extract<Session, { kind: "signed-out" }>;

export function describeTarget(mode: string): string {
	const label = mode.charAt(0).toUpperCase() + mode.slice(1);
	return typeof location === "undefined" ? label : `${label} · ${location.host}`;
}

function SignInForm({ session }: { session: SignedOut }) {
	const providers = session.providers.filter(
		(provider) =>
			provider.enabled &&
			provider.type !== "password" &&
			provider.startPath?.startsWith("/api/auth/") &&
			!provider.startPath.includes("\\"),
	);
	const password = session.providers.find((provider) => provider.type === "password" && provider.enabled);
	const [useKey, setUseKey] = useState(!password);
	const [forgot, setForgot] = useState(false);
	const [username, setUsername] = useState(password?.username ?? "");
	const [secret, setSecret] = useState("");
	const [key, setKey] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [retryUntil, setRetryUntil] = useState(0);
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		if (retryUntil <= Date.now()) return;
		const timer = setInterval(() => {
			const time = Date.now();
			setNow(time);
			if (time < retryUntil) return;
			clearInterval(timer);
			setRetryUntil(0);
			setError(null);
		}, 1_000);
		return () => clearInterval(timer);
	}, [retryUntil]);

	const waiting = Math.ceil((retryUntil - now) / 1_000);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setBusy(true);
		setError(null);
		const result: SignInResult = useKey ? await signInWithKey(key) : await signInWithPassword(username, secret);
		setBusy(false);
		if (result.ok) return;
		setError(result.error);
		if (result.retryAfter) {
			setNow(Date.now());
			setRetryUntil(Date.now() + result.retryAfter * 1_000);
		}
	};

	const message = waiting > 0 ? `Too many attempts. Try again in ${waiting}s.` : (error ?? session.reason);
	if (forgot)
		return (
			<ForgotPasswordForm
				context={organizationContext(session.organizationName) ?? describeTarget(session.mode)}
				onBack={() => setForgot(false)}
			/>
		);
	return (
		<AuthCard
			title={session.expired ? "Sign in again" : "Sign in to Signet"}
			context={organizationContext(session.organizationName) ?? describeTarget(session.mode)}
		>
			<form className="flex flex-col gap-4" onSubmit={submit} aria-label="Sign in to Signet">
				{message && <AuthMessage tone="error">{message}</AuthMessage>}
				{providers.map((provider) => (
					<Button key={provider.id} asChild variant="outline" className={AUTH_PRIMARY}>
						<a href={provider.startPath}>{provider.label ?? "Continue with SSO"}</a>
					</Button>
				))}
				{useKey ? (
					<AuthInput
						id="signet-sign-in-key"
						label="API key"
						hint="Signet trades the key for a browser session and doesn't store the key."
						type="password"
						autoComplete="off"
						spellCheck={false}
						value={key}
						onChange={(event) => setKey(event.target.value)}
						required
						autoFocus
					/>
				) : (
					<>
						<UsernameInput
							id="signet-sign-in-username"
							validate={false}
							value={username}
							onChange={(event) => setUsername(event.target.value)}
							required
							autoFocus={!username}
						/>
						<AuthInput
							id="signet-sign-in-password"
							label="Password"
							type="password"
							autoComplete="current-password"
							value={secret}
							onChange={(event) => setSecret(event.target.value)}
							required
							autoFocus={Boolean(username)}
						/>
					</>
				)}
				<Button type="submit" disabled={busy || waiting > 0} className={`mt-1 ${AUTH_PRIMARY}`}>
					{busy ? "Signing in…" : "Sign in"}
				</Button>
				{password?.passwordReset && !useKey && !session.renewal && (
					<Button type="button" variant="ghost" className={AUTH_PRIMARY} onClick={() => setForgot(true)}>
						Forgot password?
					</Button>
				)}
				{password ? (
					<Button
						type="button"
						variant="ghost"
						className={AUTH_PRIMARY}
						onClick={() => {
							setUseKey(!useKey);
							setError(null);
						}}
					>
						{useKey ? "Use username and password" : "Use an API key instead"}
					</Button>
				) : (
					<AuthMessage tone="status">Password sign-in is not configured on this daemon.</AuthMessage>
				)}
				{session.renewal && (
					<Button type="button" variant="ghost" className={AUTH_PRIMARY} onClick={() => void cancelRenewal()}>
						Not now
					</Button>
				)}
			</form>
		</AuthCard>
	);
}

export function ForgotPasswordForm({ context, onBack }: { readonly context?: string; readonly onBack: () => void }) {
	const [email, setEmail] = useState("");
	const [busy, setBusy] = useState(false);
	const [sent, setSent] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setBusy(true);
		setError(null);
		const response = await getJSONResult<{ accepted: boolean }>("/api/auth/password-reset/request", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: email.trim() }),
		});
		setBusy(false);
		if (response.data?.accepted) setSent(true);
		else setError(response.error ?? "The reset request didn't go through. Try again.");
	};
	return (
		<AuthCard
			title="Reset your password"
			description={
				sent
					? undefined
					: "Enter the email address on your account. If it matches, Signet emails you a link to choose a new password."
			}
			context={context}
		>
			{sent ? (
				<div className="flex flex-col gap-4">
					<AuthMessage tone="status">
						If an account uses {email.trim()}, a reset link is on its way. It works once and expires in 30 minutes.
					</AuthMessage>
					<Button type="button" variant="outline" className={AUTH_PRIMARY} onClick={onBack}>
						Back to sign in
					</Button>
				</div>
			) : (
				<form className="flex flex-col gap-4" onSubmit={submit} aria-label="Reset your password">
					<AuthInput
						id="signet-reset-email"
						label="Email"
						type="email"
						autoComplete="email"
						value={email}
						onChange={(event) => setEmail(event.target.value)}
						required
						autoFocus
					/>
					{error && <AuthMessage tone="error">{error}</AuthMessage>}
					<Button type="submit" disabled={busy} className={`mt-1 ${AUTH_PRIMARY}`}>
						{busy ? "Sending…" : "Email me a reset link"}
					</Button>
					<Button type="button" variant="ghost" className={AUTH_PRIMARY} onClick={onBack}>
						Back to sign in
					</Button>
				</form>
			)}
		</AuthCard>
	);
}

export function SignInScreen({ session }: { session: SignedOut }) {
	return (
		<AuthScreen
			footer={
				!session.expired &&
				session.mode === "team" &&
				!session.organizationName && <AuthLink href="/auth/setup">Claim a new organization</AuthLink>
			}
		>
			<SignInForm session={session} />
		</AuthScreen>
	);
}

export function SignInDialog({ session }: { session: SignedOut }) {
	return (
		<DialogPrimitive.Root open>
			<DialogPrimitive.Portal>
				<DialogPrimitive.Overlay data-slot="dialog-overlay" className="fixed inset-0 z-50 bg-black/50" />
				<DialogPrimitive.Content
					className="fixed top-1/2 left-1/2 z-50 w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 rounded-2xl shadow-lg outline-none sm:max-w-[440px]"
					onEscapeKeyDown={(event) => event.preventDefault()}
					onPointerDownOutside={(event) => event.preventDefault()}
					aria-describedby={undefined}
				>
					<DialogPrimitive.Title className="sr-only">Session ended</DialogPrimitive.Title>
					<SignInForm session={session} />
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}

function roleLabel(role: string): string {
	return role === "admin" ? "Administrator" : role === "readonly" ? "Read only" : "Member";
}

function formatExpiry(expiresAt: number): string {
	return new Date(expiresAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function SessionChip({ session }: { session: Session }) {
	if (session.kind === "open" && session.mode !== "local")
		return (
			<span className="font-sans text-xs text-muted-foreground" title="Trusted loopback request">
				{describeTarget(session.mode)}
			</span>
		);
	if (session.kind !== "signed-in") return null;
	const { identity, whoami } = session;
	const logout = (all: boolean) =>
		void signOut(all).catch((error: unknown) =>
			toast.error(error instanceof Error ? error.message : "Sign-out failed."),
		);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				{whoami ? (
					<button
						type="button"
						aria-label={identity.name ?? identity.sub}
						className="sig-topbar-chip sig-account-chip sig-no-drag"
					>
						<span className="sig-account-avatar" aria-hidden="true">
							{Array.from(identity.name ?? identity.sub)[0]?.toLocaleUpperCase()}
						</span>
						<span className="sig-account-name">{identity.name}</span>
					</button>
				) : (
					<Button
						variant="ghost"
						size="sm"
						className="sig-no-drag h-9 gap-2 px-2 font-sans text-xs text-muted-foreground sm:px-3"
					>
						{describeTarget(session.mode)}
					</Button>
				)}
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" sideOffset={6} className="w-72">
				<DropdownMenuLabel asChild>
					<div className="flex flex-col gap-0.5 px-2 py-2 font-sans font-normal">
						<p className="m-0 text-body font-medium text-foreground">{identity.name ?? identity.sub}</p>
						<p className="m-0 text-small text-muted-foreground">
							{whoami ? `${roleLabel(whoami.user.role)} · ${whoami.organization.name}` : identity.role}
						</p>
						{whoami && <p className="m-0 break-all font-mono text-meta text-muted-foreground">{location.origin}</p>}
						<p className="m-0 text-meta text-muted-foreground">Expires {formatExpiry(identity.expiresAt)}</p>
					</div>
				</DropdownMenuLabel>
				{whoami && (
					<>
						<DropdownMenuSeparator />
						{ACCOUNT_SETTINGS_LINKS.map((link) => (
							<DropdownMenuItem key={link.href} asChild>
								<a href={link.href}>{link.label}</a>
							</DropdownMenuItem>
						))}
					</>
				)}
				<DropdownMenuSeparator />
				<DropdownMenuItem onSelect={() => logout(false)}>Sign out of this browser</DropdownMenuItem>
				{whoami && (
					<DropdownMenuItem variant="destructive" onSelect={() => logout(true)}>
						Sign out everywhere
					</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function sessionExpiryWarning(session: Session, path: string, now = Date.now()): number | null {
	if (
		path.startsWith("/auth/") ||
		session.kind !== "signed-in" ||
		session.mode !== "team" ||
		session.whoami?.credential.kind !== "session" ||
		!session.whoami.credential.expiresAt
	)
		return null;
	const expiresAt = Date.parse(session.whoami.credential.expiresAt);
	const remaining = expiresAt - now;
	return remaining > 0 && remaining <= 300_000 ? expiresAt : null;
}

export function SessionExpiryToast({ session }: { session: Session }) {
	const expiresAt = sessionExpiryWarning(session, location.pathname);
	useEffect(() => {
		if (expiresAt === null) {
			toast.dismiss("session-expiry");
			return;
		}
		const time = new Date(expiresAt).toLocaleTimeString(undefined, { timeStyle: "short" });
		toast(`Your session ends at ${time}.`, {
			id: "session-expiry",
			duration: Number.POSITIVE_INFINITY,
			action: { label: "Sign in again", onClick: requestRenewal },
		});
		return () => {
			toast.dismiss("session-expiry");
		};
	}, [expiresAt]);
	return null;
}
