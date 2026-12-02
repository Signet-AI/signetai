import { useId } from "react";
import { Panel } from "@/components/shell/panel";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useWhoami } from "@/lib/session";
import { usePanelQuery } from "@/lib/use-panel-query";
import type { OrganizationAgent, OrganizationClassification } from "@/lib/organization";
import { agentDisplayName } from "./controls";

const NONE = "__none__";

function ImportSelect({
	label,
	placeholder,
	value,
	onChange,
	options,
}: {
	label: string;
	placeholder: string;
	value: string;
	onChange: (value: string) => void;
	options: readonly { value: string; label: string }[];
}) {
	const id = useId();
	return (
		<div className="ui-field-label">
			<span id={id}>{label}</span>
			<Select value={value || NONE} onValueChange={(next) => onChange(next === NONE ? "" : next)}>
				<SelectTrigger size="compact" className="w-full" aria-label={label} aria-labelledby={id}>
					<SelectValue placeholder={placeholder} />
				</SelectTrigger>
				<SelectContent position="popper" className="z-[60] max-h-64">
					<SelectItem value={NONE} disabled>
						{placeholder}
					</SelectItem>
					{options.map((option) => (
						<SelectItem key={option.value} value={option.value}>
							{option.label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</div>
	);
}

export function OrganizationImportFields({
	agentId,
	classification,
	onAgentChange,
	onClassificationChange,
	disabled,
}: {
	agentId: string;
	classification: string;
	onAgentChange: (value: string) => void;
	onClassificationChange: (value: string) => void;
	disabled: boolean;
}) {
	const whoami = useWhoami();
	const agents = usePanelQuery<{ agents: readonly OrganizationAgent[] }>(whoami ? "/api/agents" : null);
	const definitions = usePanelQuery<readonly OrganizationClassification[]>(whoami ? "/api/classifications" : null);
	if (!whoami) return null;
	return (
		<fieldset disabled={disabled} className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
			<legend className="sr-only">Import destination</legend>
			<Panel result={agents.result} onRetry={agents.refresh}>
				{(data) => (
					<ImportSelect
						label="Import agent"
						placeholder="Choose an agent"
						value={agentId}
						onChange={onAgentChange}
						options={data.agents
							.filter(
								(agent) =>
									agent.canActAs &&
									!agent.archivedAt &&
									(!whoami.credential.agentId || agent.id === whoami.credential.agentId) &&
									(agent.id !== whoami.organization.agentId || whoami.organization.agentModel === "single"),
							)
							.map((agent) => ({ value: agent.id, label: agentDisplayName(agent, whoami.organization.agentId) }))}
					/>
				)}
			</Panel>
			<Panel result={definitions.result} onRetry={definitions.refresh}>
				{(data) => (
					<ImportSelect
						label="Import classification"
						placeholder="Choose a classification"
						value={classification}
						onChange={onClassificationChange}
						options={[
							{ value: "none", label: "No classification" },
							...data.filter((item) => !item.archived_at).map((item) => ({ value: item.id, label: item.name })),
						]}
					/>
				)}
			</Panel>
			<p className="ui-field-hint m-0 sm:col-span-2">
				Signet applies ownership and classification before imported material reaches any reader.
			</p>
		</fieldset>
	);
}
