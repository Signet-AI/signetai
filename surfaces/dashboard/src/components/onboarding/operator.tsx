import { type FormEvent, type ReactNode, useCallback, useState } from "react";
import type { OperatorSettings } from "../../../../../platform/daemon/src/runtime/operator/settings-contract";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Input, NativeSelect } from "@/components/ui/field";
import { getJSONResult } from "@/lib/api";
import type { Whoami } from "@/lib/session";
import { usePanelQuery } from "@/lib/use-panel-query";
import { useView } from "@/lib/view-context";
import { type InviteEmail, inviteEmailMessage } from "../settings/organization/people";
import { OnboardingFrame, OnboardingStepCount } from "./frame";

const PATH = "/api/org/operator/settings";
const INVITE_ROLES = [
	{ value: "member", label: "Member" },
	{ value: "readonly", label: "Read-only" },
	{ value: "operator", label: "Operator" },
	{ value: "admin", label: "Administrator" },
] as const;

export async function completeOperatorSetup(): Promise<string | null> {
	const saved = await getJSONResult<OperatorSettings>(PATH, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ section: "complete", value: true }),
	});
	if (saved.error || !saved.data) return saved.error ?? "First-run completion was not recorded. Try again.";
	const readback = await getJSONResult<OperatorSettings>(PATH);
	if (readback.error) return readback.error;
	return readback.data?.complete ? null : "First-run completion was not recorded. Try again.";
}

export type FirstRunTakeover = (takeover: ReactNode | null) => ReactNode;

export function OperatorOnboardingGate({
	whoami,
	children,
}: {
	readonly whoami: Whoami | null;
	readonly children: FirstRunTakeover;
}) {
	return whoami?.user.role === "admin" ? (
		<OperatorGate key={whoami.user.id} organizationName={whoami.organization.name}>
			{children}
		</OperatorGate>
	) : (
		children(null)
	);
}

function OperatorGate({
	organizationName,
	children,
}: {
	readonly organizationName: string;
	readonly children: FirstRunTakeover;
}) {
	const { result, refresh } = usePanelQuery<OperatorSettings>(PATH);
	const { setView } = useView();
	const [finished, setFinished] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const finish = useCallback(async () => {
		setBusy(true);
		setError(null);
		const failure = await completeOperatorSetup();
		setBusy(false);
		if (failure) {
			setError(failure);
			return;
		}
		setView("home");
		setFinished(true);
	}, [setView]);
	if (finished || result?.data?.complete) return children(null);
	if (result?.data)
		return children(
			<InviteTeam organizationName={organizationName} busy={busy} error={error} onDone={() => void finish()} />,
		);
	const failure = error ?? (result && !result.data ? (result.error ?? "The instance could not be reached.") : null);
	return children(
		<OnboardingFrame
			label={`Opening ${organizationName}`}
			trail={[]}
			current={0}
			footer={
				<>
					<div className="footer-left" />
					{failure && (
						<button
							type="button"
							className="primary"
							disabled={busy}
							onClick={() => {
								if (error) void finish();
								else refresh();
							}}
						>
							Retry
							<span aria-hidden="true">→</span>
						</button>
					)}
				</>
			}
		>
			<div className="scene" data-step="status">
				<div className="step-intro">
					<div className="eyebrow">{organizationName}</div>
					<h1>{failure ? "Setup is not finished" : `Opening ${organizationName}…`}</h1>
					<p>
						{failure
							? "Signet could not record that this organization's first run finished. Nothing else changed."
							: "Recording that your organization is claimed."}
					</p>
				</div>
				{failure && (
					<div className="failure" role="alert">
						{failure}
					</div>
				)}
			</div>
		</OnboardingFrame>,
	);
}

export function OperatorSetup({
	organizationName,
	onComplete,
}: {
	readonly organizationName: string;
	readonly onComplete: () => void;
}) {
	return <InviteTeam organizationName={organizationName} busy={false} error={null} onDone={onComplete} />;
}

interface CreatedInvite {
	readonly id: string;
	readonly email: string;
	readonly role: string;
	readonly url: string | null;
	readonly delivery: InviteEmail;
}

export function InviteTeam({
	organizationName,
	busy,
	error,
	onDone,
}: {
	readonly organizationName: string;
	readonly busy: boolean;
	readonly error: string | null;
	readonly onDone: () => void;
}) {
	const [email, setEmail] = useState("");
	const [role, setRole] = useState<string>("member");
	const [creating, setCreating] = useState(false);
	const [inviteError, setInviteError] = useState<string | null>(null);
	const [invites, setInvites] = useState<readonly CreatedInvite[]>([]);
	const create = async (event: FormEvent) => {
		event.preventDefault();
		setCreating(true);
		setInviteError(null);
		const result = await getJSONResult<{ inviteUrl: string | null; email: InviteEmail }>("/api/org/invites", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ role, groupIds: [], ...(email.trim() ? { email: email.trim() } : {}) }),
		});
		setCreating(false);
		if (!result.data) {
			setInviteError(result.error ?? "The invitation was not created. Try again.");
			return;
		}
		const { inviteUrl: url, email: delivery } = result.data;
		setInvites((rows) => [{ id: crypto.randomUUID(), email: email.trim(), role, url, delivery }, ...rows]);
		setEmail("");
	};
	return (
		<OnboardingFrame
			label="Invite your team"
			trail={["Organization", "Invite"]}
			current={1}
			footer={
				<>
					<div className="footer-left">
						<OnboardingStepCount current={1} total={2} />
					</div>
					<button type="button" className="primary" disabled={busy || creating} onClick={onDone}>
						{busy ? "Opening…" : "Open dashboard"}
						<span aria-hidden="true">→</span>
					</button>
				</>
			}
		>
			<div className="scene" data-step="invite">
				<div className="step-intro">
					<div className="eyebrow">{organizationName} is ready</div>
					<h1>Invite your team</h1>
					<p>
						Each invitation is a one-time link. Signet emails it when email and a public URL are set up; otherwise you
						send it yourself. You can invite more people later from Settings.
					</p>
				</div>
				<div className="flex min-w-0 flex-col gap-4">
					<form className="flex flex-wrap items-center gap-2" onSubmit={(event) => void create(event)}>
						<Input
							type="email"
							aria-label="Email (optional)"
							placeholder="name@company.com (optional)"
							autoComplete="off"
							className="min-w-0 flex-1 basis-56"
							value={email}
							onChange={(event) => setEmail(event.target.value)}
						/>
						<NativeSelect
							aria-label="Role"
							className="w-36"
							value={role}
							onChange={(event) => setRole(event.target.value)}
						>
							{INVITE_ROLES.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</NativeSelect>
						<Button type="submit" size="compact" variant="outline" disabled={creating || busy}>
							{creating ? "Creating…" : "Create link"}
						</Button>
					</form>
					{invites.length > 0 && (
						<ul className="m-0 flex list-none flex-col divide-y border-y p-0" aria-label="Invitation links">
							{invites.map((invite) => (
								<li key={invite.id} className="flex min-h-[52px] flex-wrap items-center gap-x-3 py-2 text-body">
									<span className="w-40 shrink-0 truncate">{invite.email || "Anyone with the link"}</span>
									<span className="w-24 shrink-0 text-small text-muted-foreground">
										{INVITE_ROLES.find((option) => option.value === invite.role)?.label ?? invite.role}
									</span>
									{invite.url && (
										<>
											<code className="min-w-0 flex-1 truncate font-mono text-small text-muted-foreground">
												{invite.url}
											</code>
											<CopyButton value={invite.url} label="Invitation link" />
										</>
									)}
									<p className="m-0 basis-full text-small text-muted-foreground">
										{inviteEmailMessage(invite.delivery)}
									</p>
								</li>
							))}
						</ul>
					)}
					{invites.length > 0 && (
						<p className="fixture">Links are shown only here. Copy each one before you open the dashboard.</p>
					)}
					{(inviteError ?? error) && (
						<div className="failure" role="alert">
							{inviteError ?? error}
						</div>
					)}
				</div>
			</div>
		</OnboardingFrame>
	);
}
