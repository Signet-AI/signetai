import { useState } from "react";
import { Plus } from "@/components/mingcute-icons";
import { StatusLabel } from "@/components/dashboard/heading";
import { TrackedJob } from "@/components/organization/job";
import { GroupLabel, SettingsGroup } from "@/components/settings/controls";
import { DialogActions, FormDialog } from "@/components/settings/form-dialog";
import {
	ErrorLine,
	GroupHead,
	ItemCell,
	SettingsHeader,
	SettingsItem,
	SettingsRows,
	SettingsToolbar,
} from "@/components/settings/rows";
import { Button } from "@/components/ui/button";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, Input, NativeSelect, SearchField } from "@/components/ui/field";
import type { ClassificationPrincipal, OrganizationClassification, OrganizationGroup } from "@/lib/organization";
import { useCan, useWhoami } from "@/lib/session";
import { usePanelQuery } from "@/lib/use-panel-query";
import { ClassificationJobs } from "./classification-jobs";
import { PersonPicker } from "./person-picker";
import { OrgQuery, sendJSON, QueryPanel } from "./shared";

export const CLASSIFICATION_COLORS = [
	"#4d7cfe",
	"#3f7a52",
	"#96731e",
	"#b54a50",
	"#8a5cc2",
	"#2f8f8f",
	"#74818d",
] as const;

function principalName(principal: ClassificationPrincipal): string {
	return principal.displayName ?? (principal.kind === "group" ? "Team" : "Person");
}

export function ClassificationsPage({ title, description }: { readonly title: string; readonly description: string }) {
	const whoami = useWhoami();
	const canClassify = useCan("classify");
	return (
		<>
			<SettingsHeader title={title} description={description} />
			<OrgQuery<readonly OrganizationClassification[]> path="/api/classifications">
				{(data, refresh) => (
					<>
						<ClassificationsContent
							classifications={data}
							canManage={whoami?.user.compliance ?? false}
							refresh={refresh}
						/>
						<ClassificationJobs
							classifications={data}
							canManage={canClassify && (whoami?.user.compliance ?? false)}
							seesAll={whoami?.user.role === "admin"}
						/>
					</>
				)}
			</OrgQuery>
		</>
	);
}

export function ClassificationsContent({
	classifications,
	canManage,
	refresh,
}: {
	readonly classifications: readonly OrganizationClassification[];
	readonly canManage: boolean;
	readonly refresh: () => void;
}) {
	const [search, setSearch] = useState("");
	const [state, setState] = useState("active");
	const [editing, setEditing] = useState<OrganizationClassification | "new" | null>(null);
	const [items, setItems] = useState<OrganizationClassification | null>(null);
	const needle = search.trim().toLowerCase();
	const rows = classifications.filter(
		(item) =>
			(state === "" || (state === "archived" ? Boolean(item.archived_at) : !item.archived_at)) &&
			`${item.name} ${item.description ?? ""}`.toLowerCase().includes(needle),
	);
	const showAudience = classifications.some((item) => item.audience !== undefined);
	return (
		<>
			<SettingsToolbar
				end={
					canManage && (
						<Button size="compact" onClick={() => setEditing("new")}>
							<Plus aria-hidden="true" /> Create classification
						</Button>
					)
				}
			>
				<SearchField
					aria-label="Search classifications"
					placeholder="Search classifications"
					value={search}
					onChange={(event) => setSearch(event.target.value)}
				/>
				<NativeSelect aria-label="State" value={state} onChange={(event) => setState(event.target.value)}>
					<option value="active">Active</option>
					<option value="archived">Archived</option>
					<option value="">All states</option>
				</NativeSelect>
			</SettingsToolbar>
			<SettingsGroup aria-label="Classifications">
				<SettingsRows
					label="Classifications"
					empty={
						classifications.length
							? "No classifications match."
							: "No classifications yet. A classification's audience is the security boundary; administrative roles do not bypass it."
					}
				>
					{rows.map((item) => (
						<SettingsItem
							key={item.id}
							leading={
								<span className="settings-item-icon">
									<span className="settings-swatch" style={{ background: item.color ?? undefined }} />
								</span>
							}
							title={item.name}
							meta={item.description || "No description"}
							cells={
								<>
									{showAudience && (
										<ItemCell width={160} optional>
											{item.audience?.map(principalName).join(", ") || "No audience"}
										</ItemCell>
									)}
									<ItemCell width={70} optional>
										{item.archived_at ? "Archived" : "Active"}
									</ItemCell>
								</>
							}
							actions={
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button variant="ghost" size="compact" aria-label={`Actions for ${item.name}`}>
											⋯
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end">
										<DropdownMenuItem onSelect={() => setItems(item)}>View items</DropdownMenuItem>
										{canManage && <DropdownMenuItem onSelect={() => setEditing(item)}>Edit…</DropdownMenuItem>}
									</DropdownMenuContent>
								</DropdownMenu>
							}
						/>
					))}
				</SettingsRows>
			</SettingsGroup>
			{editing !== null && canManage && (
				<ClassificationEditor
					key={editing === "new" ? "new" : editing.id}
					classification={editing === "new" ? null : editing}
					onClose={() => setEditing(null)}
					onSaved={refresh}
				/>
			)}
			{items && <ClassificationItemsDialog classification={items} onClose={() => setItems(null)} />}
		</>
	);
}

function ClassificationEditor({
	classification,
	onClose,
	onSaved,
}: {
	readonly classification: OrganizationClassification | null;
	readonly onClose: () => void;
	readonly onSaved: () => void;
}) {
	const [name, setName] = useState(classification?.name ?? "");
	const [color, setColor] = useState(classification?.color ?? "");
	const [description, setDescription] = useState(classification?.description ?? "");
	const [audience, setAudience] = useState<readonly ClassificationPrincipal[]>(classification?.audience ?? []);
	const [appliers, setAppliers] = useState<readonly ClassificationPrincipal[]>(classification?.appliers ?? []);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [archiving, setArchiving] = useState(false);
	const principalsKnown =
		!classification || (classification.audience !== undefined && classification.appliers !== undefined);
	const save = async (archive = false) => {
		setBusy(true);
		setError(null);
		const path = classification
			? `/api/classifications/${encodeURIComponent(classification.id)}`
			: "/api/classifications";
		const result = await sendJSON(
			path,
			classification ? "PATCH" : "POST",
			classification
				? { name, color: color || null, description, ...(archive ? { archived: true } : {}) }
				: {
						name,
						color: color || undefined,
						description,
						audience: audience.map(({ kind, id }) => ({ kind, id })),
						appliers: appliers.map(({ kind, id }) => ({ kind, id })),
					},
		);
		if (result.data && classification && !archive && principalsKnown) {
			for (const [suffix, values] of [
				["audience", audience],
				["appliers", appliers],
			] as const) {
				const saved = await sendJSON(
					`${path}/${suffix}`,
					"PUT",
					values.map(({ kind, id }) => ({ kind, id })),
				);
				if (saved.error) {
					setError(`${suffix} was not saved: ${saved.error}`);
					setBusy(false);
					onSaved();
					return;
				}
			}
		}
		setBusy(false);
		setError(result.error);
		if (result.data) {
			onSaved();
			onClose();
		}
	};
	return (
		<FormDialog
			open
			size="wide"
			title={classification ? `Edit ${classification.name}` : "Create a classification"}
			onClose={onClose}
			busy={busy}
			onSubmit={() => void save()}
			footer={
				<>
					{classification && !classification.archived_at && (
						<Button
							type="button"
							variant="ghost"
							size="compact"
							className="settings-quiet-action mr-auto"
							disabled={busy}
							onClick={() => setArchiving(true)}
						>
							Archive classification
						</Button>
					)}
					<DialogActions
						onCancel={onClose}
						busy={busy}
						disabled={!name.trim()}
						submit={classification ? "Save classification" : "Create classification"}
					/>
				</>
			}
		>
			<div className="grid gap-3 sm:grid-cols-2">
				<Field label="Name" htmlFor="classification-name">
					<Input
						id="classification-name"
						value={name}
						autoFocus
						maxLength={128}
						onChange={(event) => setName(event.target.value)}
					/>
				</Field>
				<div className="ui-field-label">
					<span>Color</span>
					<div className="flex h-[34px] items-center gap-2">
						{CLASSIFICATION_COLORS.map((swatch) => (
							<button
								key={swatch}
								type="button"
								aria-pressed={color === swatch}
								aria-label={`Color ${swatch}`}
								className="grid size-6 place-items-center rounded-full border border-transparent aria-pressed:border-[var(--home-title)]"
								onClick={() => setColor(color === swatch ? "" : swatch)}
							>
								<span className="settings-swatch size-3.5" style={{ background: swatch }} />
							</button>
						))}
					</div>
				</div>
			</div>
			<Field label="Description" htmlFor="classification-description" hint="Who should see material with this label.">
				<textarea
					id="classification-description"
					className="settings-textarea min-h-[72px] font-sans"
					value={description}
					onChange={(event) => setDescription(event.target.value)}
				/>
			</Field>
			{principalsKnown ? (
				<>
					<PrincipalList
						title="Audience"
						hint="Only these people and teams can read classified material."
						values={audience}
						onChange={setAudience}
					/>
					<PrincipalList
						title="Appliers"
						hint="Who may apply this label. Leave empty to let material owners apply it."
						values={appliers}
						onChange={setAppliers}
					/>
				</>
			) : (
				<p role="status" className="m-0 settings-row-description">
					Audience editing is unavailable: the daemon did not return its current principals. Existing membership will
					not be overwritten.
				</p>
			)}
			<ErrorLine error={error} />
			<ConfirmationDialog
				open={archiving}
				onOpenChange={setArchiving}
				title={`Archive ${classification?.name ?? "classification"}?`}
				description="Existing assignments remain in force. It can no longer be applied to new material."
				actions={
					<>
						<Button variant="outline" onClick={() => setArchiving(false)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={() => {
								setArchiving(false);
								void save(true);
							}}
						>
							Archive classification
						</Button>
					</>
				}
			/>
		</FormDialog>
	);
}

function PrincipalList({
	title,
	hint,
	values,
	onChange,
}: {
	readonly title: string;
	readonly hint: string;
	readonly values: readonly ClassificationPrincipal[];
	readonly onChange: (values: readonly ClassificationPrincipal[]) => void;
}) {
	const groups = usePanelQuery<{ groups: readonly OrganizationGroup[] }>("/api/org/groups");
	const [kind, setKind] = useState("group");
	const add = (principal: ClassificationPrincipal) => {
		if (!values.some((item) => item.kind === principal.kind && item.id === principal.id))
			onChange([...values, principal]);
	};
	return (
		<section aria-label={title} className="flex flex-col gap-2">
			<GroupLabel suffix={hint}>{title}</GroupLabel>
			<SettingsRows label={title} empty={`No ${title.toLowerCase()} yet.`}>
				{values.map((value) => (
					<SettingsItem
						key={`${value.kind}:${value.id}`}
						dense
						title={principalName(value)}
						meta={value.kind === "group" ? "Team" : "Person"}
						actions={
							<Button
								type="button"
								variant="ghost"
								size="compact"
								className="settings-quiet-action"
								onClick={() => onChange(values.filter((item) => item !== value))}
							>
								Remove
							</Button>
						}
					/>
				))}
			</SettingsRows>
			<div className="flex flex-wrap items-start gap-2">
				<NativeSelect
					aria-label={`${title} kind`}
					className="w-[120px]"
					value={kind}
					onChange={(event) => setKind(event.target.value)}
				>
					<option value="group">Team</option>
					<option value="user">Person</option>
				</NativeSelect>
				<div className="min-w-[220px] flex-1">
					{kind === "group" ? (
						<NativeSelect
							aria-label={`Add team to ${title.toLowerCase()}`}
							value=""
							onChange={(event) => {
								const team = groups.result?.data?.groups.find((group) => group.id === event.target.value);
								if (team) add({ kind: "group", id: team.id, displayName: team.name });
							}}
						>
							<option value="">Add a team…</option>
							{groups.result?.data?.groups.map((group) => (
								<option key={group.id} value={group.id}>
									{group.name}
								</option>
							))}
						</NativeSelect>
					) : (
						<PersonPicker
							label={`Find ${title.toLowerCase()} person`}
							onSelect={(person) => add({ kind: "user", id: person.id, displayName: person.displayName })}
						/>
					)}
				</div>
			</div>
		</section>
	);
}

interface ClassificationItemPage {
	readonly items: readonly {
		target_kind: string;
		target_id: string;
		agent_id: string;
		memory?: { id: string; content: string } | null;
	}[];
	readonly nextCursor: string | null;
}

function ClassificationItemsDialog({
	classification,
	onClose,
}: {
	readonly classification: OrganizationClassification;
	readonly onClose: () => void;
}) {
	const [cursor, setCursor] = useState("");
	const [history, setHistory] = useState<readonly string[]>([]);
	const page = usePanelQuery<ClassificationItemPage>(
		`/api/classifications/${encodeURIComponent(classification.id)}/items${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
	);
	return (
		<FormDialog
			open
			size="wide"
			title={`${classification.name} items`}
			onClose={onClose}
			footer={
				<>
					<Button
						type="button"
						variant="ghost"
						size="compact"
						disabled={!history.length}
						onClick={() => {
							setCursor(history.at(-1) ?? "");
							setHistory(history.slice(0, -1));
						}}
					>
						Previous page
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="compact"
						disabled={!page.result?.data?.nextCursor}
						onClick={() => {
							const next = page.result?.data?.nextCursor;
							if (next) {
								setHistory([...history, cursor]);
								setCursor(next);
							}
						}}
					>
						Next page
					</Button>
					<Button type="button" size="compact" onClick={onClose}>
						Done
					</Button>
				</>
			}
		>
			<QueryPanel
				result={page.result}
				empty={page.result?.data?.items.length === 0}
				emptyMessage="No items you can see carry this classification."
				onRetry={page.refresh}
			>
				{(data) => (
					<SettingsRows label={`${classification.name} items`}>
						{data.items.map((item) => (
							<SettingsItem
								key={`${item.target_kind}:${item.agent_id}:${item.target_id}`}
								dense
								title={item.memory?.content.slice(0, 180) ?? `${item.target_kind} material`}
								meta={
									<>
										{item.target_kind} · <span className="font-mono">{item.target_id}</span>
									</>
								}
							/>
						))}
					</SettingsRows>
				)}
			</QueryPanel>
			<PurgeDepartedAuthor classification={classification} onComplete={page.refresh} />
		</FormDialog>
	);
}

function PurgeDepartedAuthor({
	classification,
	onComplete,
}: {
	readonly classification: OrganizationClassification;
	readonly onComplete: () => void;
}) {
	const whoami = useWhoami();
	const canClassify = useCan("classify");
	const [userId, setUserId] = useState("");
	const [counts, setCounts] = useState<Readonly<Record<string, number>> | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [jobId, setJobId] = useState<string | null>(null);
	const inAudience = classification.audience?.some((principal) =>
		principal.kind === "user"
			? principal.id === whoami?.user.id
			: whoami?.user.groups.some((group) => group.id === principal.id),
	);
	if (!canClassify || !whoami?.user.compliance || !inAudience) return null;
	const submit = async (dryRun: boolean) => {
		setBusy(true);
		setError(null);
		const result = await sendJSON<{ plan?: { counts: Readonly<Record<string, number>> }; jobId?: string }>(
			`/api/classifications/${encodeURIComponent(classification.id)}/purge-author`,
			"POST",
			{ userId, dryRun },
		);
		if (result.error) setError(result.error);
		else if (result.data?.jobId) {
			setJobId(result.data.jobId);
			setCounts(null);
		} else setCounts(result.data?.plan?.counts ?? null);
		setBusy(false);
	};
	return (
		<section aria-label="Purge a departed author's material" className="flex flex-col gap-3 border-t pt-4">
			<GroupHead label="Purge a departed author's material" />
			<p className="m-0 settings-row-description">
				Only material you can read within {classification.name} is included. The author must be deactivated.
			</p>
			<div className="flex items-end gap-2">
				<div className="flex-1">
					<Field label="Departed author's user ID" htmlFor="purge-author">
						<Input
							id="purge-author"
							value={userId}
							className="font-mono"
							onChange={(event) => {
								setUserId(event.target.value);
								setCounts(null);
								setJobId(null);
							}}
						/>
					</Field>
				</div>
				<Button
					type="button"
					variant="outline"
					size="compact"
					disabled={busy || !userId.trim()}
					onClick={() => void submit(true)}
				>
					Preview purge
				</Button>
			</div>
			{counts && (
				<>
					<dl className="m-0 flex flex-col">
						{Object.entries(counts).map(([kind, count]) => (
							<div key={kind} className="flex h-9 items-center justify-between border-b text-small last:border-0">
								<dt className="text-[var(--home-secondary)]">{kind}</dt>
								<dd className="m-0 tabular-nums">{count}</dd>
							</div>
						))}
					</dl>
					<div>
						<Button
							type="button"
							variant="destructive"
							size="compact"
							disabled={busy}
							onClick={() => void submit(false)}
						>
							Permanently purge previewed material
						</Button>
					</div>
				</>
			)}
			<ErrorLine error={error} />
			{jobId && <TrackedJob id={jobId} onComplete={onComplete} />}
			{jobId === null && counts === null && (
				<StatusLabel tone="neutral">Nothing is removed before you confirm</StatusLabel>
			)}
		</section>
	);
}
