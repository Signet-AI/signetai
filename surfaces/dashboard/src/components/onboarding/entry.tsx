import { attempt } from "@signet/core/attempt";
import { type ReactNode, useState } from "react";
import { Globe, Network, UserRound } from "@/components/mingcute-icons";
import { OnboardingFrame } from "./frame";

export function instanceOrigin(input: string): string | null {
	const url = attempt(() => new URL(input));
	if (
		!url ||
		!["https:", "http:"].includes(url.protocol) ||
		!/^[a-z\d.:[\]-]+$/i.test(url.hostname) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/"
	)
		return null;
	return url.origin;
}

type EntryChoice = "personal" | "join" | "host";

const CHOICES: readonly { id: EntryChoice; name: string; description: string; icon: typeof Globe }[] = [
	{
		id: "personal",
		name: "Personal workspace",
		description: "Memory for your own agents on this computer.",
		icon: UserRound,
	},
	{
		id: "join",
		name: "Join an organization",
		description: "Sign in to your organization's instance from this computer.",
		icon: Globe,
	},
	{
		id: "host",
		name: "Host an organization instance",
		description: "Run a shared instance on a server. No server harnesses are installed.",
		icon: Network,
	},
];

export function OnboardingEntry({
	personal,
	onPersonal,
}: {
	readonly personal: ReactNode;
	readonly onPersonal?: () => void;
}) {
	const [selected, setSelected] = useState<EntryChoice>("personal");
	const [detail, setDetail] = useState<"join" | "host" | null>(null);
	const [chosePersonal, setChosePersonal] = useState(false);
	const [url, setUrl] = useState("");
	const origin = instanceOrigin(url);
	if (chosePersonal) return personal;
	const choose = () => {
		if (selected === "personal") {
			onPersonal?.();
			setChosePersonal(true);
		} else setDetail(selected);
	};
	return (
		<OnboardingFrame
			label="Set up Signet"
			trail={[]}
			current={0}
			footer={
				<>
					<div className="footer-left">
						<button
							type="button"
							className="back"
							style={{ visibility: detail ? "visible" : "hidden" }}
							onClick={() => setDetail(null)}
						>
							Back
						</button>
					</div>
					<button
						type="button"
						className="primary"
						disabled={detail !== null && !origin}
						onClick={() => {
							if (!detail) choose();
							else if (origin) location.assign(detail === "host" ? `${origin}/auth/setup` : origin);
						}}
					>
						{detail === "host" ? "Open setup" : detail === "join" ? "Open organization" : "Continue"}
						<span aria-hidden="true">→</span>
					</button>
				</>
			}
		>
			{detail ? (
				<div className="scene" data-step="entry" key={detail}>
					<div className="step-intro">
						<div className="eyebrow">{detail === "join" ? "Join" : "Host"}</div>
						<h1>{detail === "join" ? "Join an organization" : "Host an organization instance"}</h1>
						<p>Choose the instance explicitly. Signet never switches your existing workspace for you.</p>
					</div>
					<div className="setup-details">
						{detail === "join" ? (
							<div>
								<strong>Your local workspace stays</strong>
								<p>
									Your local workspace is never replaced. Connect each harness to either personal or organization
									memory. No personal memories are copied unless you explicitly export and import them.
								</p>
								<p>
									Use an invitation from your administrator, open the organization below, or run this on your computer:
								</p>
								<pre className="fixture">
									<code>signet setup --join {origin ?? "<organization-url>"}</code>
								</pre>
							</div>
						) : (
							<div>
								<strong>Run this on the server</strong>
								<p>
									It creates a team-mode workspace, checks the public URL, and prints a setup URL and a one-time setup
									token. Keep the token private and enter it only on the claim screen.
								</p>
								<pre className="fixture">
									<code>signet setup --host</code>
								</pre>
								<p>
									Do not expose a hybrid-mode daemon behind a reverse proxy. Use team mode and HTTPS for an organization
									instance.
								</p>
							</div>
						)}
						<div className="connection-field">
							<label htmlFor="onboarding-organization-url">Organization URL</label>
							<input
								id="onboarding-organization-url"
								className="memory-input"
								type="url"
								placeholder="https://signet.example.com"
								autoComplete="off"
								value={url}
								onChange={(event) => setUrl(event.target.value)}
							/>
							{url && !origin && (
								<div className="failure" role="alert">
									Enter an HTTP or HTTPS instance origin without a path, query, fragment, or credentials.
								</div>
							)}
						</div>
					</div>
				</div>
			) : (
				<div className="scene" data-step="entry" key="choose">
					<div className="step-intro">
						<div className="eyebrow">Get started</div>
						<h1>How will you use Signet?</h1>
						<p>Use Signet for yourself, join your team, or run an organization instance.</p>
					</div>
					<div className="choices">
						{CHOICES.map((choice) => (
							<button
								type="button"
								key={choice.id}
								className={`choice ${selected === choice.id ? "selected" : ""}`}
								aria-pressed={selected === choice.id}
								onClick={() => setSelected(choice.id)}
							>
								<span className="app-icon">
									<choice.icon size={24} />
								</span>
								<span>
									<strong>{choice.name}</strong>
									<small>{choice.description}</small>
								</span>
								<span className="tick">{selected === choice.id ? "✓" : ""}</span>
							</button>
						))}
					</div>
				</div>
			)}
		</OnboardingFrame>
	);
}
