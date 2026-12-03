import type { ReactNode } from "react";
import { AdvancedSection } from "@/components/settings/advanced";
import { LicensesSection } from "@/components/settings/licenses";
import { LogsSection } from "@/components/settings/logs";
import { NetworkSection } from "@/components/settings/network";
import { SecretsSection } from "@/components/settings/secrets";
import { DevicesSection, MyAgentsSection, ProfileSection } from "@/components/settings/organization/account";
import { AgentsPage } from "@/components/settings/organization/agents";
import { ApiKeysPage } from "@/components/settings/organization/api-keys";
import { ClassificationsPage } from "@/components/settings/organization/classifications";
import { GeneralPage, OrganizationInferencePage } from "@/components/settings/organization/instance";
import { AccessPage, AuditPageView, HealthPage } from "@/components/settings/organization/oversight";
import { PeoplePage } from "@/components/settings/organization/people";
import { SecurityPage } from "@/components/settings/organization/security";
import { EmailPage } from "@/components/settings/organization/mail";
import { ManagedOnServer, useRemoteFeature } from "@/components/settings/organization/shared";
import { TeamsPage } from "@/components/settings/organization/teams";
import { SettingsHeader } from "@/components/settings/rows";
import { WorkspaceSettingsSection } from "@/components/workspace/workspace-settings-section";
import type { OrganizationNavEntry } from "@/lib/settings-navigation";

function HostSection({
	entry,
	feature,
	managed,
	children,
}: {
	readonly entry: OrganizationNavEntry;
	readonly feature: string;
	readonly managed: readonly { readonly title: string; readonly desc: string }[];
	readonly children: (allowed: boolean) => ReactNode;
}) {
	const remote = useRemoteFeature(feature);
	return (
		<>
			<SettingsHeader title={entry.label} description={entry.description} />
			{remote.loading
				? null
				: remote.allowed
					? children(true)
					: (children(false) ?? <ManagedOnServer title={entry.label} feature={feature} rows={managed} />)}
		</>
	);
}

export function OrganizationSettingsPage({ entry }: { readonly entry: OrganizationNavEntry }) {
	const props = { title: entry.label, description: entry.description };
	switch (entry.id) {
		case "profile":
			return <ProfileSection {...props} />;
		case "devices":
			return <DevicesSection {...props} />;
		case "api-keys":
			return <ApiKeysPage {...props} />;
		case "my-agents":
			return <MyAgentsSection {...props} />;
		case "workspace":
			return (
				<>
					<SettingsHeader {...props} />
					<WorkspaceSettingsSection />
				</>
			);
		case "inference":
			return <OrganizationInferencePage {...props} />;
		case "secrets":
			return (
				<HostSection entry={entry} feature="secrets.providers" managed={[]}>
					{(allowed) => (
						<SecretsSection
							backend={
								allowed ? undefined : (
									<ManagedOnServer
										title="Secret backend"
										feature="secrets.providers"
										rows={[{ title: "External providers", desc: "1Password and other secret backends." }]}
									/>
								)
							}
						/>
					)}
				</HostSection>
			);
		case "network":
			return (
				<HostSection entry={entry} feature="config.apply" managed={[]}>
					{(allowed) => (
						<NetworkSection
							sync={
								allowed ? undefined : (
									<ManagedOnServer
										title="Sync"
										feature="config.apply"
										rows={[{ title: "Cloud sync", desc: "Encrypted backup and auto-commit of workspace changes." }]}
									/>
								)
							}
						/>
					)}
				</HostSection>
			);
		case "advanced":
			return (
				<HostSection
					entry={entry}
					feature="config.apply"
					managed={[
						{ title: "Pipeline and Dreaming", desc: "Extraction, Dreaming passes and their models." },
						{ title: "Recall and privacy", desc: "Recall tuning, telemetry and token budgets." },
					]}
				>
					{(allowed) => (allowed ? <AdvancedSection /> : null)}
				</HostSection>
			);
		case "general":
			return <GeneralPage {...props} />;
		case "people":
			return <PeoplePage {...props} />;
		case "teams":
			return <TeamsPage {...props} />;
		case "org-agents":
			return <AgentsPage {...props} />;
		case "security":
			return <SecurityPage {...props} />;
		case "email":
			return <EmailPage {...props} />;
		case "classifications":
			return <ClassificationsPage {...props} />;
		case "access":
			return <AccessPage {...props} />;
		case "audit":
			return <AuditPageView {...props} />;
		case "health":
			return <HealthPage {...props} />;
		case "logs":
			return (
				<>
					<SettingsHeader {...props} />
					<LogsSection />
				</>
			);
		case "licenses":
			return (
				<>
					<SettingsHeader {...props} />
					<LicensesSection />
				</>
			);
		default:
			return <SettingsHeader {...props} />;
	}
}
