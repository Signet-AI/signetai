import { useRef, useState } from "react";
import type {
	OperatorSettings,
	OperatorSettingsInput,
} from "../../../../../../platform/daemon/src/runtime/operator/settings-contract";
import { HomeSourceRow } from "@/components/home/sources";
import { agentDisplayName } from "@/components/organization/controls";
import { GroupLabel, SettingRow, SettingSelect, SettingsGroup } from "@/components/settings/controls";
import { DialogActions, FormDialog } from "@/components/settings/form-dialog";
import { ErrorLine, SettingsItem, SettingsRows } from "@/components/settings/rows";
import { ConnectSourceDialog } from "@/components/sources/connect-source-dialog";
import { NotPermitted } from "@/components/shell/not-permitted";
import { Button } from "@/components/ui/button";
import { Field, NativeSelect } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { api, type SignetSource } from "@/lib/api";
import type { OrganizationAgent, OrganizationClassification } from "@/lib/organization";
import { parsePersonalMemories, personalMemoryCopy, type PersonalMemory } from "@/lib/personal-memory-copy";
import { useCan, useWhoami } from "@/lib/session";
import { usePanelQuery } from "@/lib/use-panel-query";
import { OrgQuery, sendJSON, QueryPanel } from "./shared";

export function OrganizationImportGroup({ onImported }: { readonly onImported: () => void }) {
	const whoami = useWhoami();
	const allowed = useCan("documents");
	const [importing, setImporting] = useState(false);
	const [copying, setCopying] = useState(false);
	if (!allowed) return <NotPermitted what="Importing files" permission="documents" />;
	return (
		<SettingsGroup title="Import">
			<SettingRow
				title="Import files and transcripts"
				desc="Choose who owns the imported material and who may read it before uploading."
			>
				<Button variant="outline" size="compact" onClick={() => setImporting(true)}>
					Import files or transcripts
				</Button>
			</SettingRow>
			{whoami?.agents.defaultWrite && (
				<SettingRow
					title="Copy personal memories"
					desc="Bring selected memories from a personal Signet export. Originals stay unchanged."
				>
					<Button variant="outline" size="compact" onClick={() => setCopying(true)}>
						Copy memories…
					</Button>
				</SettingRow>
			)}
			<ConnectSourceDialog open={importing} onClose={() => setImporting(false)} onConnected={onImported} />
			{whoami?.agents.defaultWrite && copying && (
				<PersonalMemoryCopyDialog agentId={whoami.agents.defaultWrite} onClose={() => setCopying(false)} />
			)}
		</SettingsGroup>
	);
}

export function PersonalMemoryCopyDialog({
	agentId,
	onClose,
}: {
	readonly agentId: string;
	readonly onClose: () => void;
}) {
	const file = useRef<HTMLInputElement>(null);
	const { result, refresh } = usePanelQuery<readonly { id: string; name: string }[]>("/api/classifications");
	const [fileName, setFileName] = useState("");
	const [rows, setRows] = useState<readonly PersonalMemory[]>([]);
	const [sourceAgent, setSourceAgent] = useState("");
	const [selected, setSelected] = useState<readonly string[]>([]);
	const [classification, setClassification] = useState("");
	const [preview, setPreview] = useState<File | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [copied, setCopied] = useState(false);
	const load = async (chosen: File | undefined) => {
		setRows([]);
		setSelected([]);
		setPreview(null);
		setCopied(false);
		setError(null);
		setFileName(chosen?.name ?? "");
		if (!chosen) return;
		try {
			if (chosen.size > 4 * 1024 * 1024) throw new Error("Export exceeds 4 MiB");
			const memories = parsePersonalMemories(await chosen.text());
			setRows(memories);
			setSourceAgent(memories[0]?.agent_id ?? "");
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Invalid export");
		}
	};
	const copy = async () => {
		if (!preview || busy) return;
		setBusy(true);
		setError(null);
		const response = await api.importSources([preview], "skip", [], {
			agentId,
			classificationId: classification || undefined,
		});
		setBusy(false);
		if (!response.ok || !response.data || response.data.failed)
			setError(response.error ?? "The import did not finish. Review the destination and retry.");
		else {
			setCopied(true);
			setPreview(null);
			setSelected([]);
		}
	};
	const visible = rows.filter((row) => row.agent_id === sourceAgent);
	return (
		<FormDialog
			open
			size="wide"
			title="Copy personal memories"
			onClose={onClose}
			busy={busy}
			onSubmit={() => {
				if (preview) void copy();
				else {
					setError(null);
					try {
						setPreview(personalMemoryCopy(rows, selected, sourceAgent));
					} catch (cause) {
						setError(cause instanceof Error ? cause.message : "Invalid selection");
					}
				}
			}}
			footer={
				copied ? (
					<DialogActions cancel="Done" onCancel={onClose} />
				) : (
					<DialogActions
						onCancel={preview ? () => setPreview(null) : onClose}
						cancel={preview ? "Back" : "Cancel"}
						busy={busy}
						disabled={!selected.length || !result?.data}
						submit={preview ? (busy ? "Copying evidence…" : "Copy selected memories") : "Preview selected copy"}
					/>
				)
			}
		>
			<p className="m-0 settings-row-description">
				On your personal machine, run <code className="font-mono">signet --local export</code> and choose its
				memories.jsonl file. Only the records you select are uploaded, as evidence. Original IDs, authors and timestamps
				stay as provenance, never as organization identity.
			</p>
			<div className="flex items-center gap-3">
				<input
					ref={file}
					type="file"
					accept=".jsonl,.ndjson"
					className="sr-only"
					aria-label="Personal memory export"
					disabled={busy}
					onChange={(event) => void load(event.target.files?.[0])}
				/>
				<Button type="button" variant="outline" size="compact" disabled={busy} onClick={() => file.current?.click()}>
					Choose export…
				</Button>
				<span className="min-w-0 truncate text-small text-[var(--home-secondary)]">
					{fileName || "memories.jsonl, up to 4 MiB and 1,000 memories"}
				</span>
			</div>
			{copied ? (
				<p role="status" className="m-0 text-small">
					Evidence copied. Originals are unchanged. Dreaming derives organization memory from the imported evidence.
				</p>
			) : preview ? (
				<div className="settings-reveal">
					<p role="status" className="m-0 text-small">
						Dry run: {selected.length} selected memories, {preview.size} bytes of evidence to {agentId}. Nothing has
						been uploaded. The destination rechecks access and classification when you confirm.
					</p>
					<SettingsRows label="Selected memories">
						{visible
							.filter((row) => selected.includes(row.id))
							.map((row) => (
								<SettingsItem key={row.id} dense title={row.content} />
							))}
					</SettingsRows>
				</div>
			) : (
				rows.length > 0 && (
					<>
						<div className="grid gap-3 sm:grid-cols-2">
							<Field label="Original agent" htmlFor="copy-source-agent">
								<NativeSelect
									id="copy-source-agent"
									value={sourceAgent}
									disabled={busy}
									onChange={(event) => {
										setSourceAgent(event.target.value);
										setSelected([]);
									}}
								>
									{[...new Set(rows.map((row) => row.agent_id))].map((id) => (
										<option key={id} value={id}>
											{id}
										</option>
									))}
								</NativeSelect>
							</Field>
							<QueryPanel result={result} onRetry={refresh}>
								{(classifications) => (
									<Field label="Destination classification" htmlFor="copy-classification">
										<NativeSelect
											id="copy-classification"
											value={classification}
											disabled={busy}
											onChange={(event) => setClassification(event.target.value)}
										>
											<option value="">Unclassified</option>
											{classifications.map((item) => (
												<option key={item.id} value={item.id}>
													{item.name}
												</option>
											))}
										</NativeSelect>
									</Field>
								)}
							</QueryPanel>
						</div>
						<div className="flex items-center justify-between">
							<span className="settings-group-label m-0">
								{selected.length} of {visible.length} selected
							</span>
							<Button
								type="button"
								variant="ghost"
								size="compact"
								onClick={() => setSelected(selected.length === visible.length ? [] : visible.map((row) => row.id))}
							>
								{selected.length === visible.length ? "Select none" : "Select all"}
							</Button>
						</div>
						<div className="max-h-64 overflow-y-auto">
							<SettingsRows label="Personal memories">
								{visible.map((row) => (
									<SettingsItem
										key={row.id}
										dense
										title={row.content}
										actions={
											<Switch
												aria-label={`Copy ${row.content.slice(0, 40)}`}
												checked={selected.includes(row.id)}
												disabled={busy}
												onCheckedChange={(checked) =>
													setSelected(checked ? [...selected, row.id] : selected.filter((id) => id !== row.id))
												}
											/>
										}
									/>
								))}
							</SettingsRows>
						</div>
					</>
				)
			)}
			<ErrorLine error={error} />
		</FormDialog>
	);
}

export function OrganizationSourcesGroup() {
	return (
		<SettingsGroup aria-label="Sources">
			<GroupLabel>Sources</GroupLabel>
			<OrgQuery<{ sources: readonly SignetSource[] }>
				path="/api/sources"
				empty={(data) => data.sources.length === 0}
				emptyMessage="No sources connected yet."
			>
				{(data, refresh) => (
					<div className="divide-y">
						{data.sources.map((source) => (
							<HomeSourceRow key={source.id} source={source} onMutate={refresh} />
						))}
					</div>
				)}
			</OrgQuery>
		</SettingsGroup>
	);
}

export function SourceDefaultsGroup() {
	return (
		<OrgQuery<OperatorSettings> path="/api/org/operator/settings">
			{(settings, refresh) => (
				<SourceDefaults key={JSON.stringify(settings.sourcesDefaults)} settings={settings} refresh={refresh} />
			)}
		</OrgQuery>
	);
}

function SourceDefaults({ settings, refresh }: { readonly settings: OperatorSettings; readonly refresh: () => void }) {
	const organizationAgentId = useWhoami()?.organization.agentId ?? null;
	const agents = usePanelQuery<{ agents: readonly OrganizationAgent[] }>("/api/agents");
	const classifications = usePanelQuery<readonly OrganizationClassification[]>("/api/classifications");
	const [agentId, setAgentId] = useState(settings.sourcesDefaults.agentId);
	const [classificationId, setClassificationId] = useState(settings.sourcesDefaults.classificationId ?? "");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const dirty =
		agentId !== settings.sourcesDefaults.agentId ||
		(classificationId || null) !== settings.sourcesDefaults.classificationId;
	const save = async () => {
		setBusy(true);
		const input: OperatorSettingsInput = {
			section: "sourcesDefaults",
			value: { agentId, classificationId: classificationId || null },
		};
		const result = await sendJSON<OperatorSettings>("/api/org/operator/settings", "PATCH", input);
		setBusy(false);
		setError(result.error);
		if (result.data) refresh();
	};
	return (
		<SettingsGroup title="Defaults for new sources">
			<SettingRow title="Default agent" desc="Which agent owns material from a newly connected source.">
				<SettingSelect
					value={agentId}
					onChange={(value) => setAgentId(value || agentId)}
					options={(agents.result?.data?.agents ?? [])
						.filter((agent) => !agent.archivedAt)
						.map((agent) => ({ value: agent.id, label: agentDisplayName(agent, organizationAgentId) }))}
				/>
			</SettingRow>
			<SettingRow title="Default classification" desc="Applied before anyone can read the new material.">
				<SettingSelect
					value={classificationId}
					onChange={setClassificationId}
					placeholder="Unclassified"
					options={(classifications.result?.data ?? [])
						.filter((item) => !item.archived_at)
						.map((item) => ({ value: item.id, label: item.name }))}
				/>
			</SettingRow>
			<div className="flex items-center justify-end gap-3 pt-2">
				<ErrorLine error={error} />
				<Button size="compact" disabled={busy || !dirty} onClick={() => void save()}>
					Save defaults
				</Button>
			</div>
		</SettingsGroup>
	);
}
