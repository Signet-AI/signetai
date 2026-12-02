import { useState } from "react";
import type {
	OperatorSettings,
	OperatorSettingsInput,
} from "../../../../../platform/daemon/src/operator-settings-contract";
import { Panel } from "@/components/shell/panel";
import { SettingInput, SettingRow, SettingSelect, SettingsGroup } from "@/components/settings/controls";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { getJSONResult } from "@/lib/api";
import type { OrganizationClassification, OrganizationSettings } from "@/lib/organization";
import { usePanelQuery } from "@/lib/use-panel-query";

const PROVIDERS = [
	{ value: "openai-compatible", label: "OpenAI-compatible endpoint" },
	{ value: "openai", label: "OpenAI" },
	{ value: "anthropic", label: "Anthropic" },
	{ value: "google", label: "Google" },
	{ value: "openrouter", label: "OpenRouter" },
] as const;
const EMBEDDINGS = [
	{ value: "native", label: "Built-in local model" },
	{ value: "ollama", label: "Ollama" },
	{ value: "llama-cpp", label: "llama.cpp" },
	{ value: "openai", label: "OpenAI" },
] as const;

export function OrganizationGeneralSection() {
	const operator = usePanelQuery<OperatorSettings>("/api/org/operator/settings");
	const organization = usePanelQuery<OrganizationSettings>("/api/org/settings");
	const agents = usePanelQuery<{ agents: readonly { id: string; name: string; kind: string; canActAs: boolean }[] }>(
		"/api/agents",
	);
	const classifications = usePanelQuery<readonly OrganizationClassification[]>("/api/classifications");
	return (
		<Panel result={operator.result} onRetry={operator.refresh}>
			{(settings) => (
				<Panel result={organization.result} onRetry={organization.refresh}>
					{(org) => (
						<GeneralForm
							key={JSON.stringify([settings, org.name])}
							settings={settings}
							name={org.name}
							agents={(agents.result?.data?.agents ?? []).filter((agent) => agent.canActAs)}
							classifications={classifications.result?.data ?? []}
							onSaved={() => {
								operator.refresh();
								organization.refresh();
							}}
						/>
					)}
				</Panel>
			)}
		</Panel>
	);
}

function GeneralForm({
	settings,
	name: savedName,
	agents,
	classifications,
	onSaved,
}: {
	readonly settings: OperatorSettings;
	readonly name: string;
	readonly agents: readonly { id: string; name: string; kind: string }[];
	readonly classifications: readonly OrganizationClassification[];
	readonly onSaved: () => void;
}) {
	const [name, setName] = useState(savedName);
	const [draft, setDraft] = useState(settings);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const inference = draft.inference;
	const embedding = draft.embedding;
	const changes: OperatorSettingsInput[] = [];
	if (JSON.stringify(draft.inference) !== JSON.stringify(settings.inference))
		changes.push({ section: "inference", value: draft.inference });
	if (JSON.stringify(draft.embedding) !== JSON.stringify(settings.embedding))
		changes.push({ section: "embedding", value: draft.embedding });
	if (draft.instructions !== settings.instructions)
		changes.push({ section: "instructions", value: draft.instructions });
	if (JSON.stringify(draft.sourcesDefaults) !== JSON.stringify(settings.sourcesDefaults))
		changes.push({ section: "sourcesDefaults", value: draft.sourcesDefaults });
	const dirty = changes.length > 0 || name.trim() !== savedName;
	const save = async () => {
		setBusy(true);
		setError(null);
		if (name.trim() !== savedName) {
			const result = await getJSONResult("/api/org/settings", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: name.trim() }),
			});
			if (result.error) {
				setBusy(false);
				setError(result.error);
				return;
			}
		}
		for (const change of changes) {
			const result = await getJSONResult<OperatorSettings>("/api/org/operator/settings", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(change),
			});
			if (result.error) {
				setBusy(false);
				setError(`${change.section}: ${result.error}`);
				onSaved();
				return;
			}
		}
		setBusy(false);
		onSaved();
	};
	const setInference = (value: Partial<OperatorSettings["inference"]>) =>
		setDraft({ ...draft, inference: { ...inference, ...value } });
	const setEmbedding = (value: Partial<OperatorSettings["embedding"]>) =>
		setDraft({ ...draft, embedding: { ...embedding, ...value } });
	return (
		<div className="flex flex-col">
			<SettingsGroup title="Organization">
				<SettingRow title="Name" desc="Shown on sign-in, invitations, and Home.">
					<SettingInput value={name} onChange={setName} />
				</SettingRow>
			</SettingsGroup>
			<SettingsGroup title="Organization instructions">
				<p className="settings-row-description mt-0 mb-3">
					The organization agent's AGENTS.md: company conventions and how your organization works. Not a personal
					profile.
				</p>
				<textarea
					aria-label="Organization instructions"
					className="min-h-48 w-full resize-y rounded-[var(--control-radius)] border bg-card p-[18px] font-mono text-[12px] leading-[1.7] text-foreground"
					maxLength={65536}
					value={draft.instructions}
					onChange={(event) => setDraft({ ...draft, instructions: event.target.value })}
				/>
			</SettingsGroup>
			<SettingsGroup title="AI provider" suffix="Optional. Keyword search works without one.">
				<SettingRow title="Provider" desc="Organizes organization memory in the background.">
					<SettingSelect
						value={inference.provider === "none" ? "" : inference.provider}
						options={[...PROVIDERS]}
						placeholder="Not set up"
						onChange={(value) => {
							const provider = PROVIDERS.find((item) => item.value === value)?.value ?? "none";
							setInference({ provider });
						}}
					/>
				</SettingRow>
				{inference.provider !== "none" && (
					<>
						<SettingRow title="Model">
							<SettingInput value={inference.model} onChange={(model) => setInference({ model })} />
						</SettingRow>
						<SettingRow title="Endpoint" desc="Required for OpenAI-compatible servers.">
							<SettingInput
								value={inference.endpoint ?? ""}
								placeholder="https://…"
								onChange={(endpoint) => setInference({ endpoint: endpoint || null })}
							/>
						</SettingRow>
						<SettingRow title="API key secret" desc="The name of a secret in Secrets. Keys never go in settings.">
							<SettingInput
								value={inference.credentialRef ?? ""}
								placeholder="OPENAI_API_KEY"
								onChange={(credentialRef) => setInference({ credentialRef: credentialRef || null })}
							/>
						</SettingRow>
						<SettingRow
							title="Send evidence to this provider"
							desc="Required for remote providers. Relevant organization evidence is sent to organize memory."
						>
							<Switch
								checked={inference.allowRemote}
								aria-label="Send evidence to this provider"
								onCheckedChange={(allowRemote) => setInference({ allowRemote })}
							/>
						</SettingRow>
					</>
				)}
			</SettingsGroup>
			<SettingsGroup title="Search by meaning" suffix="Optional. Keyword search works without it.">
				<SettingRow title="Embedding provider" desc="Hosted embeddings send evidence to that endpoint.">
					<SettingSelect
						value={embedding.provider === "none" ? "" : embedding.provider}
						options={[...EMBEDDINGS]}
						placeholder="Keyword search only"
						onChange={(value) => {
							const provider = EMBEDDINGS.find((item) => item.value === value)?.value ?? "none";
							setEmbedding({ provider });
						}}
					/>
				</SettingRow>
				{embedding.provider !== "none" && (
					<>
						<SettingRow title="Model">
							<SettingInput value={embedding.model} onChange={(model) => setEmbedding({ model })} />
						</SettingRow>
						<SettingRow title="Dimensions">
							<SettingInput
								type="number"
								value={String(embedding.dimensions)}
								onChange={(dimensions) => setEmbedding({ dimensions: Number(dimensions) })}
							/>
						</SettingRow>
						{embedding.provider !== "native" && (
							<SettingRow title="Endpoint">
								<SettingInput
									value={embedding.endpoint ?? ""}
									placeholder="http://127.0.0.1:11434"
									onChange={(endpoint) => setEmbedding({ endpoint: endpoint || null })}
								/>
							</SettingRow>
						)}
						{embedding.provider === "openai" && (
							<SettingRow title="API key secret" desc="The name of a secret in Secrets.">
								<SettingInput
									value={embedding.credentialRef ?? ""}
									placeholder="OPENAI_API_KEY"
									onChange={(credentialRef) => setEmbedding({ credentialRef: credentialRef || null })}
								/>
							</SettingRow>
						)}
					</>
				)}
			</SettingsGroup>
			<SettingsGroup title="Shared sources">
				<SettingRow title="Default agent" desc="Owner preselected when you connect an organization source.">
					<SettingSelect
						value={draft.sourcesDefaults.agentId}
						options={agents.map((agent) => ({
							value: agent.id,
							label: agent.kind === "organization" ? "Organization memory" : agent.name,
						}))}
						onChange={(agentId) =>
							agentId && setDraft({ ...draft, sourcesDefaults: { ...draft.sourcesDefaults, agentId } })
						}
					/>
				</SettingRow>
				<SettingRow title="Default classification" desc="Applied unless you choose another when connecting.">
					<SettingSelect
						value={draft.sourcesDefaults.classificationId ?? ""}
						options={classifications.map((item) => ({ value: item.id, label: item.name }))}
						placeholder="Unclassified"
						onChange={(classificationId) =>
							setDraft({
								...draft,
								sourcesDefaults: { ...draft.sourcesDefaults, classificationId: classificationId || null },
							})
						}
					/>
				</SettingRow>
			</SettingsGroup>
			<div className="flex items-center justify-end gap-3 pt-5">
				{error && (
					<p role="alert" className="m-0 mr-auto text-small text-destructive">
						{error}
					</p>
				)}
				<Button size="compact" disabled={!dirty || busy || !name.trim()} onClick={() => void save()}>
					{busy ? "Saving…" : "Save changes"}
				</Button>
			</div>
		</div>
	);
}
