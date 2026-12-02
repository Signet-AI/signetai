import { useState } from "react";
import type {
	OperatorSettings,
	OperatorSettingsInput,
} from "../../../../../../platform/daemon/src/operator-settings-contract";
import { AddSecretDialog } from "@/components/secrets/add-secret-dialog";
import {
	OrganizationConvertSlot,
	ORGANIZATION_CONVERT_AVAILABLE,
} from "@/components/settings/organization-convert-slot";
import {
	SettingInput,
	SettingNumber,
	SettingRow,
	SettingSelect,
	SettingValue,
	SettingsGroup,
} from "@/components/settings/controls";
import { InferenceSection } from "@/components/settings/inference";
import { ErrorLine, SettingsHeader } from "@/components/settings/rows";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import type { OrganizationSettings } from "@/lib/organization";
import { refreshSession } from "@/lib/session";
import { useAsync } from "@/lib/use-async";
import { ManagedOnServer, OrgQuery, sendJSON, useRemoteFeature } from "./shared";

const OPERATOR = "/api/org/operator/settings";

export function GeneralPage({ title, description }: { readonly title: string; readonly description: string }) {
	return (
		<>
			<SettingsHeader title={title} description={description} />
			<OrgQuery<OrganizationSettings> path="/api/org/settings">
				{(settings, refreshSettings) => (
					<OrgQuery<OperatorSettings> path={OPERATOR}>
						{(operator, refreshOperator) => (
							<GeneralContent
								key={`${settings.name}:${operator.instructions.length}`}
								settings={settings}
								operator={operator}
								refresh={() => {
									refreshSettings();
									refreshOperator();
								}}
							/>
						)}
					</OrgQuery>
				)}
			</OrgQuery>
			{ORGANIZATION_CONVERT_AVAILABLE && (
				<SettingsGroup title="Turn this Signet into an organization">
					<OrganizationConvertSlot />
				</SettingsGroup>
			)}
		</>
	);
}

function GeneralContent({
	settings,
	operator,
	refresh,
}: {
	readonly settings: OrganizationSettings;
	readonly operator: OperatorSettings;
	readonly refresh: () => void;
}) {
	const [name, setName] = useState(settings.name);
	const [instructions, setInstructions] = useState(operator.instructions);
	const [selfService, setSelfService] = useState(settings.personalAgentsSelfService ?? false);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);
	const [busy, setBusy] = useState(false);
	const dirtySettings =
		name.trim() !== settings.name ||
		(settings.personalAgentsSelfService !== undefined && selfService !== settings.personalAgentsSelfService);
	const dirtyInstructions = instructions !== operator.instructions;
	const save = async () => {
		setBusy(true);
		setSaved(false);
		setError(null);
		if (dirtySettings) {
			const result = await sendJSON("/api/org/settings", "PATCH", {
				name: name.trim(),
				...(settings.personalAgentsSelfService !== undefined ? { personalAgentsSelfService: selfService } : {}),
			});
			if (result.error) {
				setError(result.error);
				setBusy(false);
				return;
			}
			await refreshSession();
		}
		if (dirtyInstructions) {
			const input: OperatorSettingsInput = { section: "instructions", value: instructions };
			const result = await sendJSON<OperatorSettings>(OPERATOR, "PATCH", input);
			if (result.error) {
				setError(`Organization name saved; instructions were not: ${result.error}`);
				setBusy(false);
				refresh();
				return;
			}
		}
		setBusy(false);
		setSaved(true);
		refresh();
	};
	return (
		<>
			<SettingsGroup title="Organization">
				<SettingRow title="Name" desc="Shown in the dashboard, invitations and sign-in.">
					<SettingInput value={name} onChange={setName} />
				</SettingRow>
				<SettingRow
					title="Agent model"
					desc={
						(settings.agentModel ?? "") === "single"
							? "Everyone writes to one organization agent."
							: "Each person writes to their own personal agent."
					}
				>
					<SettingValue
						value={settings.agentModel === "single" ? "One shared agent" : "Personal agents"}
						sub="set at claim"
					/>
				</SettingRow>
				{settings.personalAgentsSelfService !== undefined && (
					<SettingRow title="People can create personal agents" desc="Lets members add agents from My agents.">
						<Switch
							checked={selfService}
							onCheckedChange={setSelfService}
							aria-label="People can create personal agents"
						/>
					</SettingRow>
				)}
			</SettingsGroup>
			<SettingsGroup title="Organization instructions">
				<p className="m-0 pb-2 settings-row-description">
					The organization agent's AGENTS.md: company conventions and how your organization works. This is not a
					developer's personal profile.
				</p>
				<textarea
					aria-label="Organization instructions"
					className="settings-textarea min-h-[220px]"
					maxLength={65536}
					value={instructions}
					onChange={(event) => setInstructions(event.target.value)}
				/>
			</SettingsGroup>
			<div className="flex items-center justify-end gap-3 pt-4">
				<ErrorLine error={error} />
				{saved && (
					<p role="status" className="m-0 text-small text-[var(--home-secondary)]">
						Saved.
					</p>
				)}
				<Button
					size="compact"
					disabled={busy || !name.trim() || (!dirtySettings && !dirtyInstructions)}
					onClick={() => void save()}
				>
					{busy ? "Saving…" : "Save changes"}
				</Button>
			</div>
		</>
	);
}

const PROVIDERS = [
	{ value: "none", label: "Not set up" },
	{ value: "openai-compatible", label: "OpenAI-compatible endpoint" },
	{ value: "openai", label: "OpenAI" },
	{ value: "anthropic", label: "Anthropic" },
	{ value: "google", label: "Google" },
	{ value: "openrouter", label: "OpenRouter" },
] as const;
const EMBEDDINGS = [
	{ value: "none", label: "Keyword search only" },
	{ value: "native", label: "Built-in" },
	{ value: "ollama", label: "Ollama" },
	{ value: "llama-cpp", label: "llama.cpp" },
	{ value: "openai", label: "OpenAI" },
] as const;

export function OrganizationInferencePage({
	title,
	description,
}: {
	readonly title: string;
	readonly description: string;
}) {
	const routing = useRemoteFeature("inference.local");
	return (
		<>
			<SettingsHeader title={title} description={description} />
			<OrgQuery<OperatorSettings> path={OPERATOR}>
				{(settings, refresh) => (
					<InferenceContent
						key={JSON.stringify([settings.inference, settings.embedding])}
						settings={settings}
						refresh={refresh}
					/>
				)}
			</OrgQuery>
			{routing.loading ? null : routing.allowed ? (
				<InferenceSection />
			) : (
				<ManagedOnServer
					title="Model routing on the server"
					feature="inference.local"
					rows={[
						{ title: "Providers and accounts", desc: "Local models, subscriptions and provider sign-in." },
						{ title: "Routing", desc: "Which model each memory task uses." },
					]}
				/>
			)}
		</>
	);
}

function InferenceContent({
	settings,
	refresh,
}: {
	readonly settings: OperatorSettings;
	readonly refresh: () => void;
}) {
	const secrets = useAsync(() => api.getSecrets(), { key: "secrets" });
	const [inference, setInference] = useState(settings.inference);
	const [embedding, setEmbedding] = useState(settings.embedding);
	const [adding, setAdding] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);
	const [busy, setBusy] = useState(false);
	const secretOptions = (current: string | null) =>
		[...new Set([...(secrets.data?.secrets ?? []), ...(current ? [current] : [])])].map((name) => ({
			value: name,
			label: name,
		}));
	const dirtyInference = JSON.stringify(inference) !== JSON.stringify(settings.inference);
	const dirtyEmbedding = JSON.stringify(embedding) !== JSON.stringify(settings.embedding);
	const save = async () => {
		setBusy(true);
		setSaved(false);
		setError(null);
		const steps: OperatorSettingsInput[] = [
			...(dirtyInference ? [{ section: "inference" as const, value: inference }] : []),
			...(dirtyEmbedding ? [{ section: "embedding" as const, value: embedding }] : []),
		];
		for (const input of steps) {
			const result = await sendJSON<OperatorSettings>(OPERATOR, "PATCH", input);
			if (result.error) {
				setError(`${input.section === "inference" ? "AI provider" : "Search"} was not saved: ${result.error}`);
				setBusy(false);
				return;
			}
		}
		setBusy(false);
		setSaved(true);
		refresh();
	};
	return (
		<>
			<SettingsGroup title="AI provider">
				<SettingRow title="Provider" desc="Used by Dreaming and summaries. Memory and keyword search work without one.">
					<SettingSelect
						value={inference.provider}
						onChange={(value) => {
							const provider = PROVIDERS.find((item) => item.value === value)?.value ?? "none";
							setInference({ ...inference, provider });
						}}
						options={PROVIDERS.map((item) => ({ value: item.value, label: item.label }))}
					/>
				</SettingRow>
				{inference.provider !== "none" && (
					<>
						<SettingRow title="Model">
							<SettingInput value={inference.model} onChange={(model) => setInference({ ...inference, model })} />
						</SettingRow>
						<SettingRow
							title="Endpoint"
							desc={inference.provider === "openai-compatible" ? "Required." : "Optional. Leave empty for the default."}
						>
							<SettingInput
								value={inference.endpoint ?? ""}
								placeholder="https://"
								onChange={(endpoint) => setInference({ ...inference, endpoint: endpoint || null })}
							/>
						</SettingRow>
						<SettingRow title="API key" desc="A secret stored on this instance.">
							<SettingSelect
								value={inference.credentialRef ?? ""}
								placeholder="Choose a secret"
								onChange={(credentialRef) => setInference({ ...inference, credentialRef: credentialRef || null })}
								options={secretOptions(inference.credentialRef)}
							/>
						</SettingRow>
						<SettingRow
							title="Allow remote processing"
							desc="Send organization evidence to this provider. Required unless the endpoint is on this machine."
						>
							<Switch
								checked={inference.allowRemote}
								onCheckedChange={(allowRemote) => setInference({ ...inference, allowRemote })}
								aria-label="Allow remote processing"
							/>
						</SettingRow>
					</>
				)}
			</SettingsGroup>
			<SettingsGroup title="Search">
				<SettingRow title="Embeddings" desc="Semantic search. Keyword search is always available.">
					<SettingSelect
						value={embedding.provider}
						onChange={(value) => {
							const provider = EMBEDDINGS.find((item) => item.value === value)?.value ?? "none";
							setEmbedding({ ...embedding, provider });
						}}
						options={EMBEDDINGS.map((item) => ({ value: item.value, label: item.label }))}
					/>
				</SettingRow>
				{embedding.provider !== "none" && (
					<>
						<SettingRow title="Model">
							<SettingInput value={embedding.model} onChange={(model) => setEmbedding({ ...embedding, model })} />
						</SettingRow>
						<SettingRow title="Dimensions" desc="Must match the model's output size.">
							<SettingNumber
								value={String(embedding.dimensions)}
								min={1}
								max={65536}
								onCommit={(dimensions) => setEmbedding({ ...embedding, dimensions })}
							/>
						</SettingRow>
						{embedding.provider !== "native" && (
							<SettingRow title="Endpoint">
								<SettingInput
									value={embedding.endpoint ?? ""}
									placeholder="https://"
									onChange={(endpoint) => setEmbedding({ ...embedding, endpoint: endpoint || null })}
								/>
							</SettingRow>
						)}
						{embedding.provider === "openai" && (
							<SettingRow title="API key">
								<SettingSelect
									value={embedding.credentialRef ?? ""}
									placeholder="Choose a secret"
									onChange={(credentialRef) => setEmbedding({ ...embedding, credentialRef: credentialRef || null })}
									options={secretOptions(embedding.credentialRef)}
								/>
							</SettingRow>
						)}
						<p className="m-0 settings-row-description">
							Hosted embeddings send evidence to that endpoint. A changed profile may need the index transition to
							finish before semantic search uses it.
						</p>
					</>
				)}
			</SettingsGroup>
			<div className="flex items-center justify-end gap-3 pt-4">
				<ErrorLine error={error} />
				{saved && (
					<p role="status" className="m-0 text-small text-[var(--home-secondary)]">
						Saved.
					</p>
				)}
				<Button variant="ghost" size="compact" onClick={() => setAdding(true)}>
					Add a secret…
				</Button>
				<Button size="compact" disabled={busy || (!dirtyInference && !dirtyEmbedding)} onClick={() => void save()}>
					{busy ? "Saving…" : "Save changes"}
				</Button>
			</div>
			<AddSecretDialog open={adding} onClose={() => setAdding(false)} onAdded={() => void secrets.refresh()} />
		</>
	);
}
