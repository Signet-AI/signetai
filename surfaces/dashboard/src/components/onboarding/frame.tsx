import type { ReactNode } from "react";
import { SignetMark } from "@/components/icons";
import "./onboarding.css";

export function OnboardingFrame({
	label,
	trail,
	current,
	footer,
	children,
}: {
	readonly label: string;
	readonly trail: readonly string[];
	readonly current: number;
	readonly footer: ReactNode;
	readonly children: ReactNode;
}) {
	return (
		<section className="onboarding" aria-label={label}>
			<div className="onboarding-page">
				<header className="top">
					<div className="wordmark">
						<SignetMark width={26} height={28} />
						Signet
					</div>
					{trail.length > 0 && (
						<ol className="step-trail" aria-label="Setup progress">
							{trail.map((name, index) => (
								<li key={name} aria-current={index === current ? "step" : undefined} data-complete={index < current}>
									<span className="step-number">{index < current ? "✓" : String(index + 1).padStart(2, "0")}</span>
									<span>{name}</span>
								</li>
							))}
						</ol>
					)}
				</header>
				<div className="body">{children}</div>
				<footer className="footer">{footer}</footer>
			</div>
		</section>
	);
}

export function OnboardingStepCount({ current, total }: { readonly current: number; readonly total: number }) {
	return (
		<span className="step-count">
			Step {current + 1} of {total}
		</span>
	);
}
