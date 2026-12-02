import { type ReactNode, useEffect, useState } from "react";
import { Switch } from "@/components/ui/switch";
import { getJSONResult } from "@/lib/api";
import type { OrganizationAgent } from "@/lib/organization";
import type { Whoami } from "@/lib/session";
import { usePanelQuery } from "@/lib/use-panel-query";
import { OnboardingFrame, OnboardingStepCount } from "./frame";

export interface MemberOnboardingStatus {
	readonly version: string;
	readonly acknowledged: boolean;
	readonly complete: boolean;
}

const STATUS_PATH = "/api/auth/onboarding";

export function OrganizationOnboardingGate({
	whoami,
	children,
}: {
	readonly whoami: Whoami | null;
	readonly children: (takeover: ReactNode | null) => ReactNode;
}) {
	if (!whoami || whoami.user.role === "admin" || whoami.user.role === "operator") return children(null);
	return (
		<MemberGate key={whoami.user.id} whoami={whoami}>
			{children}
		</MemberGate>
	);
}

function MemberGate({
	whoami,
	children,
}: {
	readonly whoami: Whoami;
	readonly children: (takeover: ReactNode | null) => ReactNode;
}) {
	const { result, refresh } = usePanelQuery<MemberOnboardingStatus>(STATUS_PATH);
	const [status, setStatus] = useState<MemberOnboardingStatus | null>(null);
	const [finished, setFinished] = useState(false);
	useEffect(() => {
		if (result?.data) setStatus(result.data);
	}, [result]);
	if (finished || status?.complete) return children(null);
	if (status)
		return children(<MemberOnboarding whoami={whoami} status={status} onComplete={() => setFinished(true)} />);
	const failure = result && !result.data ? (result.error ?? "The instance could not be reached.") : null;
	return children(
		<OnboardingFrame
			label={`Join ${whoami.organization.name}`}
			trail={[]}
			current={0}
			footer={
				<>
					<div className="footer-left" />
					{failure && (
						<button type="button" className="primary" onClick={refresh}>
							Retry
							<span aria-hidden="true">→</span>
						</button>
					)}
				</>
			}
		>
			<div className="scene" data-step="status">
				<div className="step-intro">
					<div className="eyebrow">{whoami.organization.name}</div>
					<h1>{failure ? "Couldn't check your setup" : `Opening ${whoami.organization.name}…`}</h1>
					<p>{failure ? "Your account is fine. Retry when the instance is reachable." : "Checking your onboarding."}</p>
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

export function MemberSetup({ whoami, onComplete }: { readonly whoami: Whoami; readonly onComplete: () => void }) {
	const { result } = usePanelQuery<MemberOnboardingStatus>(STATUS_PATH);
	return result?.data ? <MemberOnboarding whoami={whoami} status={result.data} onComplete={onComplete} /> : null;
}

function agentName(agents: readonly OrganizationAgent[] | undefined, id: string | null, fallback: string): string {
	const agent = agents?.find((item) => item.id === id);
	if (!agent) return fallback;
	return agent.kind === "organization" ? "Organization memory" : agent.name;
}

export function MemberOnboarding({
	whoami,
	status,
	onComplete,
}: {
	readonly whoami: Whoami;
	readonly status: MemberOnboardingStatus;
	readonly onComplete: () => void;
}) {
	const organization = whoami.organization.name;
	const agents = usePanelQuery<{ agents: readonly OrganizationAgent[] }>("/api/agents").result?.data?.agents;
	const teamAgents = (agents ?? []).filter((agent) => agent.kind === "team" && agent.canActAs && !agent.archivedAt);
	const [acknowledged, setAcknowledged] = useState(status.acknowledged);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const post = (body: object) =>
		getJSONResult<MemberOnboardingStatus>(STATUS_PATH, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	const finish = async () => {
		if (!acknowledged || busy) return;
		setBusy(true);
		setError(null);
		if (!status.acknowledged) {
			const recorded = await post({ action: "acknowledge", version: status.version });
			if (!recorded.data?.acknowledged) {
				setBusy(false);
				setError(recorded.error ?? "Your acknowledgement was not recorded. Try again.");
				return;
			}
		}
		const completed = await post({ action: "complete" });
		setBusy(false);
		if (completed.data?.complete) onComplete();
		else setError(completed.error ?? "Completion was not recorded. Try again.");
	};
	const rows = [
		{
			title: "You write to",
			value: agentName(agents, whoami.agents.defaultWrite, "Your personal agent"),
			detail: "Sessions from your harnesses are saved to your personal agent.",
		},
		{
			title: "You read from",
			value: [
				agentName(agents, whoami.agents.defaultRead, "Organization memory"),
				...teamAgents.map((agent) => agent.name),
			].join(", "),
			detail: "Organization memory is your default for reading, plus the team agents you can use.",
		},
		{
			title: "Who can read yours",
			value: "Your organization",
			detail:
				"Your personal agent is yours to organize. The organization can read it unless it's hidden. Choosing a personal agent doesn't make its contents private.",
		},
		{
			title: "Classified material",
			value: "Only its audience",
			detail:
				"Only people in every applied classification's audience can read it. Administrators don't get an exception.",
		},
	];
	return (
		<OnboardingFrame
			label={`How sharing works in ${organization}`}
			trail={["Account", "Sharing"]}
			current={1}
			footer={
				<>
					<div className="footer-left">
						<OnboardingStepCount current={1} total={2} />
					</div>
					<button type="button" className="primary" disabled={!acknowledged || busy} onClick={() => void finish()}>
						{busy ? "Saving…" : `Continue to ${organization}`}
						<span aria-hidden="true">→</span>
					</button>
				</>
			}
		>
			<div className="scene" data-step="sharing">
				<div className="step-intro">
					<div className="eyebrow">{organization} on Signet</div>
					<h1>How sharing works in {organization}</h1>
					<p>
						Your memories are saved to your own agent, and people in {organization} can read them unless you hide them.
						Review this before you connect a harness.
					</p>
				</div>
				<div className="setup-details">
					{rows.map((row) => (
						<div key={row.title}>
							<strong>{row.title}</strong>
							<span className="setup-state">{row.value}</span>
							<p>{row.detail}</p>
						</div>
					))}
				</div>
				<div className="dreaming-choice">
					<div>
						<strong>I understand what is shared</strong>
						<p id="member-sharing-acknowledgement">Required to join {organization}. Recorded once for your account.</p>
					</div>
					<Switch
						checked={acknowledged}
						disabled={busy || status.acknowledged}
						onCheckedChange={setAcknowledged}
						aria-label="I understand what my organization can read and how classifications restrict access"
						aria-describedby="member-sharing-acknowledgement"
					/>
				</div>
				{error && (
					<div className="failure" role="alert">
						{error}
					</div>
				)}
			</div>
		</OnboardingFrame>
	);
}
