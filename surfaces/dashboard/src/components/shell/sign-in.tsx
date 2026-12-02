import { type FormEvent, type ReactNode, useEffect, useState } from "react";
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
import { SignetMark } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import {
	type Session,
	type SignInResult,
	cancelRenewal,
	requestRenewal,
	signInWithKey,
	signInWithPassword,
	signOut,
} from "@/lib/session";
import heroBackground from "@/assets/hero-bg.avif";
import { ACCOUNT_SETTINGS_LINKS } from "@/lib/settings-navigation";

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
	return (
		<form className="flex flex-col gap-5" onSubmit={submit} aria-label="Sign in to Signet">
			<AuthHeading
				title={session.expired ? "Sign in again" : "Sign in to Signet"}
				target={
					session.organizationName
						? `${session.organizationName} · ${typeof location === "undefined" ? "" : location.origin}`
						: describeTarget(session.mode)
				}
			/>
			{message && (
				<p role="alert" className="m-0 text-center text-[13px] text-destructive">
					{message}
				</p>
			)}
			{providers.map((provider) => (
				<Button key={provider.id} asChild variant="outline" className="h-9 w-full rounded-full">
					<a href={provider.startPath}>{provider.label ?? "Continue with SSO"}</a>
				</Button>
			))}
			{useKey ? (
				<FormField
					id="signet-sign-in-key"
					label="API key"
					hint="Signet trades the key for a browser session and doesn't store the key."
				>
					<Input
						id="signet-sign-in-key"
						type="password"
						className="h-9 text-[13px]"
						autoComplete="off"
						spellCheck={false}
						value={key}
						onChange={(event) => setKey(event.target.value)}
						required
						autoFocus
					/>
				</FormField>
			) : (
				<>
					<FormField id="signet-sign-in-username" label="Username">
						<Input
							id="signet-sign-in-username"
							className="h-9 text-[13px]"
							autoComplete="username"
							value={username}
							onChange={(event) => setUsername(event.target.value)}
							required
							autoFocus={!username}
						/>
					</FormField>
					<FormField id="signet-sign-in-password" label="Password">
						<Input
							id="signet-sign-in-password"
							type="password"
							className="h-9 text-[13px]"
							autoComplete="current-password"
							value={secret}
							onChange={(event) => setSecret(event.target.value)}
							required
							autoFocus={Boolean(username)}
						/>
					</FormField>
				</>
			)}
			<Button type="submit" disabled={busy || waiting > 0} className="mt-1 h-9 w-full rounded-full">
				{busy ? "Signing in…" : "Sign in"}
			</Button>
			{password ? (
				<>
					<div className="flex items-center gap-3 text-xs text-muted-foreground">
						<span className="h-px flex-1 bg-border" />
						or
						<span className="h-px flex-1 bg-border" />
					</div>
					<Button
						type="button"
						variant="outline"
						className="h-9 w-full rounded-full"
						onClick={() => {
							setUseKey(!useKey);
							setError(null);
						}}
					>
						{useKey ? "Use username and password" : "Use an API key instead"}
					</Button>
				</>
			) : (
				<p className="m-0 text-center text-[13px] text-muted-foreground">
					Password sign-in is not configured on this daemon.
				</p>
			)}
			{!session.expired && session.mode === "team" && !session.organizationName && (
				<a
					className="self-center text-[13px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
					href="/auth/setup"
				>
					Claim a new organization
				</a>
			)}
			{session.renewal && (
				<Button type="button" variant="ghost" size="sm" className="self-center" onClick={() => void cancelRenewal()}>
					Not now
				</Button>
			)}
		</form>
	);
}

export function FormField({
	id,
	label,
	hint,
	children,
}: {
	id: string;
	label: string;
	hint?: string;
	children: ReactNode;
}) {
	return (
		<div className="flex flex-col gap-1.5">
			<label htmlFor={id} className="text-[13px] font-medium">
				{label}
			</label>
			{children}
			{hint && <p className="m-0 text-xs text-muted-foreground">{hint}</p>}
		</div>
	);
}

const HERO_SHADE = [
	"linear-gradient(180deg, rgba(4, 15, 26, 0) 55%, rgba(4, 15, 26, 0.82) 100%)",
	"linear-gradient(90deg, rgba(4, 15, 26, 0.25) 0%, rgba(4, 15, 26, 0) 40%)",
].join(", ");

export function AuthScreen({ children }: { children: ReactNode }) {
	return (
		<div className="grid h-full min-h-0 overflow-auto bg-background text-foreground lg:grid-cols-2">
			<div className="flex flex-col p-6 md:p-10">
				<div className="flex items-center justify-center gap-2.5 md:justify-start">
					<SignetMark className="h-6 w-5 shrink-0" aria-hidden="true" />
					<span className="text-[15px] font-medium tracking-tight">Signet</span>
				</div>
				<div className="flex flex-1 items-center justify-center py-10">
					<div className="w-full max-w-[340px]">{children}</div>
				</div>
			</div>
			<div className="hidden p-3 lg:block">
				<div
					className="relative h-full overflow-hidden rounded-[20px] bg-[#040f1a]"
					style={{
						backgroundImage: `${HERO_SHADE}, url(${heroBackground})`,
						backgroundSize: "cover",
						backgroundPosition: "84% 50%",
					}}
				>
					<p className="absolute inset-x-10 bottom-10 m-0 text-[clamp(28px,2.7vw,44px)] leading-[1] font-medium tracking-[-0.055em] text-white">
						The memory layer
						<br />
						<span className="text-[#a9b8f4]">for every agent you use.</span>
					</p>
				</div>
			</div>
		</div>
	);
}

export function AuthHeading({ title, target, description }: { title: string; target?: string; description?: string }) {
	return (
		<div className="flex flex-col items-center gap-3 text-center">
			<h1 className="m-0 text-[28px] leading-[1.1] font-medium tracking-[-0.035em]">{title}</h1>
			{target && (
				<p className="m-0 rounded-full border px-2.5 py-0.5 font-mono text-[11px] text-muted-foreground">{target}</p>
			)}
			{description && <p className="m-0 text-[13px] text-muted-foreground">{description}</p>}
		</div>
	);
}

export function SignInScreen({ session }: { session: SignedOut }) {
	return (
		<AuthScreen>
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
					className="fixed top-1/2 left-1/2 z-50 w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 rounded-[16px] border bg-card p-7 outline-none sm:max-w-[380px]"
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
