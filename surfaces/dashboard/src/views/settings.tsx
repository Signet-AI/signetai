import { NotPermitted } from "@/components/shell/not-permitted";
import { ApiKeysSection } from "@/components/settings/api-keys";
import { ConnectorsSection } from "@/components/settings/connectors";
import { LogsSection } from "@/components/settings/logs";
import { LicensesSection } from "@/components/settings/licenses";
import { SecretsSection } from "@/components/settings/secrets";
import { AdvancedSection } from "@/components/settings/advanced";
import { InferenceSection } from "@/components/settings/inference";
import { NetworkSection } from "@/components/settings/network";
import { ConvertToOrganizationSection } from "@/components/settings/organization-convert";
import { WorkspaceSettingsSection } from "@/components/workspace/workspace-settings-section";
import type { SettingsSection } from "@/lib/settings-sections";
import { ORGANIZATION_NAV, OrganizationSection } from "@/views/organization";
import { organizationSections } from "@/lib/organization";
import { useCan, useWhoami } from "@/lib/session";
import { useView } from "@/lib/view-context";
import { SearchField } from "@/components/ui/field";
import {
	FolderOpen,
	Link2,
	Globe,
	Sun,
	KeyRound,
	SquareTerminal,
	Settings,
	FileText,
	ShieldCheck,
} from "@/components/mingcute-icons";
import { useEffect, useState } from "react";

const NAV: {
	id: SettingsSection;
	label: string;
	icon: typeof FolderOpen;
	group: "Workspace" | "System";
	keywords: string;
	adminOnly?: boolean;
}[] = [
	{
		id: "workspace",
		label: "Data & files",
		icon: FolderOpen,
		group: "Workspace",
		keywords: "storage files import recovery backup",
	},
	{
		id: "connectors",
		label: "Connectors",
		icon: Link2,
		group: "Workspace",
		keywords: "harness agents integrations connect disconnect",
		adminOnly: true,
	},
	{
		id: "network",
		label: "Network",
		icon: Globe,
		group: "Workspace",
		keywords: "daemon port address sync",
		adminOnly: true,
	},
	{
		id: "inference",
		label: "Inference",
		icon: Sun,
		group: "Workspace",
		keywords: "models providers embeddings api accounts",
		adminOnly: true,
	},
	{
		id: "secrets",
		label: "Secrets",
		icon: KeyRound,
		group: "Workspace",
		keywords: "password keys credentials vault 1password",
		adminOnly: true,
	},
	{
		id: "api-keys",
		label: "API keys",
		icon: ShieldCheck,
		group: "Workspace",
		keywords: "api keys team access teammates tokens revoke connectors",
		adminOnly: true,
	},
	{
		id: "organization",
		label: "Organization",
		icon: Globe,
		group: "Workspace",
		keywords: "organization team invite people share convert",
		adminOnly: true,
	},
	{
		id: "logs",
		label: "Logs",
		icon: SquareTerminal,
		group: "System",
		keywords: "logs telemetry health events",
		adminOnly: true,
	},
	{
		id: "advanced",
		label: "Advanced",
		icon: Settings,
		group: "System",
		keywords: "pipeline dreaming recall privacy telemetry tokens extraction",
		adminOnly: true,
	},
	{
		id: "licenses",
		label: "Licenses",
		icon: FileText,
		group: "System",
		keywords: "licenses attribution dependencies about",
	},
];

export function SettingsView() {
	const { settingsSection: section, openSettings } = useView();
	const isAdmin = useCan("admin");
	const whoami = useWhoami();
	const organizationNav = ORGANIZATION_NAV.filter((item) =>
		organizationSections(Boolean(whoami), whoami?.user.role ?? "", whoami?.user.compliance ?? false).includes(item.id),
	);
	const orgCurrent = ORGANIZATION_NAV.find((item) => item.id === section);
	const current = NAV.find((n) => n.id === section);
	const [query, setQuery] = useState("");
	const search = query.trim().toLowerCase();
	const visible = NAV.filter(
		(item) =>
			(!whoami || (item.id !== "api-keys" && item.id !== "organization")) &&
			`${item.label} ${item.keywords} ${whoami && item.id === "connectors" ? "devices" : ""}`
				.toLowerCase()
				.includes(search),
	);
	return (
		<section className="settings-page" aria-label="Settings">
			<div className="settings-workspace">
				<nav aria-label="Settings sections" className="settings-section-nav">
					<SearchField
						className="settings-nav-search"
						placeholder="Search"
						aria-label="Search settings"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
					<div className="settings-nav-groups">
						{(["Workspace", "System"] as const).map((group) => {
							const items = visible.filter((item) => item.group === group);
							if (!items.length) return null;
							return (
								<section className="settings-nav-group" key={group} aria-label={group}>
									<h3 className="settings-nav-group-label">{group}</h3>
									<div className="settings-group-items">
										{items.map((item) => (
											<button
												key={item.id}
												type="button"
												onClick={() => openSettings(item.id)}
												aria-current={section === item.id ? "page" : undefined}
												className="settings-section-link"
											>
												<item.icon className="size-[18px] shrink-0" aria-hidden="true" />
												{whoami && item.id === "connectors" ? "Devices and connectors" : item.label}
												{item.adminOnly && !isAdmin && !(whoami && item.id === "connectors") && (
													<span className="ml-auto text-[10px] text-muted-foreground">Admin</span>
												)}
											</button>
										))}
									</div>
								</section>
							);
						})}
						{(["Teams", "Organization", "Compliance"] as const).map((group) => {
							const items = organizationNav.filter(
								(item) => item.group === group && item.label.toLowerCase().includes(search),
							);
							return items.length ? (
								<section className="settings-nav-group" key={group} aria-label={group}>
									<h3 className="settings-nav-group-label">{group}</h3>
									<div className="settings-group-items">
										{items.map((item) => (
											<button
												key={item.id}
												type="button"
												onClick={() => openSettings(item.id)}
												aria-current={section === item.id ? "page" : undefined}
												className="settings-section-link"
											>
												{item.label}
											</button>
										))}
									</div>
								</section>
							) : null;
						})}
						{!visible.length && !organizationNav.length && (
							<p className="px-3 text-small text-muted-foreground" role="status">
								No settings found.
							</p>
						)}
					</div>
				</nav>

				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					<div className="settings-scroll">
						<div className="settings-content">
							<h2 className="settings-title">
								{whoami && section === "connectors"
									? "Devices and connectors"
									: whoami && orgCurrent
										? orgCurrent.label
										: current?.label}
							</h2>
							{whoami && orgCurrent ? (
								<OrganizationSection key={orgCurrent.id} section={orgCurrent.id} />
							) : current?.adminOnly && !isAdmin && !(whoami && section === "connectors") ? (
								<NotPermitted what={`${current.label} settings`} permission="admin" className="max-w-xl" />
							) : (
								<>
									{section === "workspace" && <WorkspaceSettingsSection />}
									{section === "connectors" &&
										(whoami ? (
											<div className="flex flex-col gap-3">
												<p className="settings-row-description">
													Harnesses run on your devices, not on this instance. Manage your devices and connector keys in
													My account.
												</p>
												<a className="settings-section-link" href="#account/devices">
													Open Devices and connectors
												</a>
											</div>
										) : (
											<ConnectorsSection />
										))}
									{section === "network" && <NetworkSection />}
									{section === "inference" && <InferenceSection />}
									{section === "secrets" && <SecretsSection />}
									{section === "api-keys" && <ApiKeysSection />}
									{section === "logs" && <LogsSection />}
									{section === "advanced" && <AdvancedSection />}
									{section === "licenses" && <LicensesSection />}
									{section === "organization" && !whoami && <ConvertToOrganizationSection />}
								</>
							)}
						</div>
					</div>
				</div>
			</div>
		</section>
	);
}

export function useSettingsHotkey() {
	const { openSettings } = useView();
	useEffect(() => {
		function onKey(e: KeyboardEvent) {
			if (e.key === "," && (e.metaKey || e.ctrlKey)) {
				e.preventDefault();
				openSettings();
			}
		}
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [openSettings]);
}
