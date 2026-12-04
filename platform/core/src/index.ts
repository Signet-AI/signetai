export { readMemoriesFtsCanonicalRowCount } from "./fts-schema";
export { renderResultAttribution } from "./result-attribution";
export type { ResultAttribution, AttributionName } from "./result-attribution";
export { attempt, attemptAsync } from "./attempt";
export {
	DISPLAY_NAME_HELP,
	suggestUsername,
	USERNAME_HELP,
	USERNAME_MAX_LENGTH,
	USERNAME_PATTERN,
	USERNAME_RULE,
	usernameProblem,
} from "./username";
export { Signet } from "./signet";
export { inspectRootGit, managedGitignoreUpdate } from "./git-transition";
export {
	prepareRootGitArchive,
	planRootGitArchive,
	verifyRootGitArchive,
	restoreVerifiedRootGitArchive,
} from "./git-archive-retirement";
export type { RootGitArchive, RootGitArchivePlan, RootGitArchiveVerification } from "./git-archive-retirement";
export type { ManagedGitignoreUpdate, RootGitInventory, RootGitMode } from "./git-transition";
export { aggregateProtection, PROTECTION_COMPONENT_IDS, validateRestoreReceipt } from "./protection";
export type {
	ProtectionComponent,
	ProtectionComponentId,
	ProtectionComponentStatus,
	ProtectionStatus,
	RestoreReceipt,
	RestoreReceiptInput,
} from "./protection";
export { buildProtectionEvidence, computeProtectionDigests } from "./protection-evidence";
export type { ProtectionEvidence, ProtectionEvidenceOptions } from "./protection-evidence";
export {
	execFileHidden,
	renderExecFileHiddenModule,
	execFileSyncHidden,
	execSyncHidden,
	spawnHidden,
	spawnSyncHidden,
} from "./child-process";
export type { ChildProcess, ChildProcessWithoutNullStreams, SpawnSyncReturns } from "./child-process";
export { Database, configureSqliteJournalConnection, findSqliteVecExtension, loadSqliteVec } from "./database";
export {
	__setSecretStoreLockHookForTests,
	__setSecretStoreWriteHookForTests,
	deleteLocalSecret,
	execWithSecrets,
	getLocalSecretProviderHealth,
	getLocalSecretValue,
	hasLocalSecret,
	listLocalSecretNames,
	localSecretProvider,
	normalizeSecretExecTimeoutMs,
	parseLocalSecretName,
	putLocalSecret,
	SecretKeyringError,
	setMachineIdResolverForTests,
	setSecretEventRecorder,
	setSecretKeyringAdapterForTests,
} from "./secrets";
export type {
	ExecResult,
	SecretContextV1,
	SecretDescriptorV1,
	SecretEventRecorder,
	SecretExecOptions,
	SecretProviderHealthV1,
	SecretProviderV1,
	ResolvedSecretV1,
} from "./secrets";
export { getSecretKeyring, setSecretKeyringForTests } from "./secrets-keyring";
export type {
	SecretKeyringAdapter,
	SecretKeyringAccessOptions,
	SecretKeyringResult,
	SecretKeyringState,
} from "./secrets-keyring";
export { detectFilesystemType, isNetworkFilesystem, resolveSqliteJournalConfig } from "./sqlite-journal";
export type { SqliteJournalConfig, SqliteJournalMode } from "./sqlite-journal";
export {
	DEFAULT_TELEMETRY_FLUSH_BATCH_SIZE,
	DEFAULT_TELEMETRY_FLUSH_INTERVAL_MS,
	DEFAULT_TELEMETRY_POSTHOG_API_KEY,
	DEFAULT_TELEMETRY_POSTHOG_HOST,
} from "./telemetry-config";
export {
	MEMORY_TYPES,
	EXTRACTION_STATUSES,
	JOB_STATUSES,
	HISTORY_EVENTS,
	DECISION_ACTIONS,
	PIPELINE_FLAGS,
	ENTITY_TYPES,
	ATTRIBUTE_KINDS,
	ATTRIBUTE_STATUSES,
	CLAIM_TIME_PRECISIONS,
	DEPENDENCY_DESCRIPTIONS,
	DEPENDENCY_TYPES,
	TASK_STATUSES,
	ONTOLOGY_PROPOSAL_STATUSES,
	ONTOLOGY_PROPOSAL_OPERATIONS,
	EPISTEMIC_ASSERTION_PREDICATES,
	EPISTEMIC_ASSERTION_STATUSES,
	ONTOLOGY_CONTRADICTION_STATUSES,
	DEFAULT_PROVIDER_RATE_LIMIT,
	TELEMETRY_DEPLOYMENT_ROLES,
	TELEMETRY_INSTALL_CHANNELS,
	ACCOUNTING_PROVENANCES,
	summarizeAccountingProvenance,
	DREAMING_PASS_TYPES,
} from "./types";
export type {
	Agent,
	AgentManifest,
	AgentConfig,
	LlmProvider,
	LlmGenerateOptions,
	LlmUsage,
	LlmCacheRequestAccounting,
	LlmGenerateResult,
	AccountingProvenance,
	AccountingSummaryProvenance,
	ReadPolicy,
	AgentDefinition,
	Memory,
	MemoryType,
	Conversation,
	Embedding,
	MemoryHistory,
	MemoryJob,
	Entity,
	Relation,
	MemoryEntityMention,
	ExtractionStatus,
	JobStatus,
	HistoryEvent,
	DecisionAction,
	PipelineFlag,
	PipelineV2Config,
	PipelineExtractionConfig,
	PipelineWorkerConfig,
	PipelineClaudeCodeConfig,
	PipelineGraphConfig,
	PipelineTraversalConfig,
	PipelineRerankerConfig,
	PipelineRerankerDevice,
	PipelineReflectionsConfig,
	PipelineAutonomousConfig,
	PipelineRepairConfig,
	PipelineDocumentsConfig,
	PipelineGuardrailsConfig,
	PipelineTelemetryConfig,
	TelemetryDeploymentRole,
	TelemetryInstallChannel,
	PipelineEmbeddingTrackerConfig,
	PipelineContinuityConfig,
	ProviderRateLimitConfig,
	PipelineProceduralConfig,
	ExtractedFact,
	ExtractedEntity,
	ExtractionResult,
	DecisionProposal,
	DecisionResult,
	EntityType,
	AttributeKind,
	ClaimTimePrecision,
	AttributeStatus,
	DependencyType,
	TaskStatus,
	OntologyProposalStatus,
	OntologyProposalOperation,
	OntologyProposal,
	EpistemicAssertionPredicate,
	EpistemicAssertionStatus,
	EpistemicAssertion,
	OntologyContradictionStatus,
	OntologyContradiction,
	EntityAspect,
	EntityAlias,
	EntityAttribute,
	EntityDependency,
	TaskMeta,
	PipelineSignificanceConfig,
	PipelineModelRegistryConfig,
	PipelineHintsConfig,
	DreamingSurprisalConfig,
	DreamingConfig,
	DreamingPassType,
	DreamingPolicies,
	ModelRegistryEntry,
} from "./types";
export {
	DEFAULT_PIPELINE_TIMEOUT_MS,
	OPENCODE_PIPELINE_AGENT,
	OPENCODE_PIPELINE_SYSTEM_PROMPT,
	PIPELINE_PROVIDER_CHOICES,
	SYNTHESIS_PROVIDER_CHOICES,
	defaultPipelineModel,
	isPipelineProvider,
	isSynthesisProvider,
} from "./pipeline-providers";
export type { PipelineProviderChoice, SynthesisProviderChoice } from "./pipeline-providers";
export {
	MODEL_DEFAULTS,
	PIPELINE_MODEL_CATALOG,
	modelDefaultForProvider,
	modelPresetsForProvider,
} from "./llm-model-catalog";
export type { ModelCatalogProvider, PipelineModelPreset } from "./llm-model-catalog";
export { parseManifest, generateManifest } from "./manifest";
export { parseSoul, generateSoul } from "./soul";
export { parseMemory, generateMemory, type ParsedMemory } from "./memory";
export {
	CREDENTIAL_KINDS,
	REDACTED_CREDENTIAL,
	findCredentialSpans,
	redactCredentials,
	redactCredentialsDeep,
} from "./credential-detection";
export type { CredentialKind, CredentialSpan } from "./credential-detection";
export {
	LOOPBACK_HOST,
	NETWORK_MODES,
	isLoopbackBind,
	isTailnetAddress,
	normalizeLoopbackHost,
	normalizeNetworkMode,
	normalizePublicUrl,
	networkModeFromBindHost,
	PUBLIC_URL_RULE,
	planListenAddresses,
	readNetworkMode,
	resolveNetworkBinding,
} from "./network";
export type { ListenPlan, ListenStatus, NetworkMode } from "./network";
export { loadConfiguredHarnesses, parseHarnessList } from "./harness-config";
export { resolveSignetDaemonUrl } from "./daemon-url";
export {
	DAEMON_READINESS_STALL_MS,
	daemonProgressKey,
	describeDaemonPhase,
	probeDaemonHealth,
	waitForDaemonReadiness,
} from "./daemon-health";
export type {
	DaemonHealthState,
	DaemonPhase,
	DaemonReadinessResult,
	LiveDaemonHealthState,
} from "./daemon-health";
export type { SignetDaemonUrlOptions } from "./daemon-url";
export {
	DAEMON_RUNTIME_ENV,
	DAEMON_RUNTIME_VALUES,
	DEFAULT_DAEMON_RUNTIME,
	parseDaemonRuntime,
	resolveDaemonRuntime,
} from "./daemon-runtime";
export type { DaemonRuntime } from "./daemon-runtime";
export {
	LAUNCHD_DAEMON_LABEL,
	launchdDaemonLabel,
	launchdDaemonLegacyPlistPath,
	launchdDaemonPlistPath,
	buildLaunchdEnvironment,
	buildLaunchdPlist,
	findLaunchdExecutable,
	resolveLaunchdExecutable,
} from "./launchd";
export type { LaunchdEnvironmentInput, LaunchdPlistInput } from "./launchd";
export {
	composeApiUserContent,
	escapeMemoryContextForFence,
	StreamingMemoryContextScrubber,
	stripInternalMemoryContext,
	wrapMemoryContext,
} from "./memory-context";
export {
	createFreshWorkspaceV2,
	currentArtifactRelativePath,
	findExistingWorkspaceDatabase,
	hasExistingLegacyWorkspaceState,
	hasExistingWorkspaceState,
	persistWorkspaceLayout,
	readWorkspaceLayoutOverrides,
	resolveWorkspaceLayout,
	resolveWorkspaceLayoutAs,
	serializeWorkspaceLayout,
	WORKSPACE_LAYOUT_V1,
	WORKSPACE_LAYOUT_V2,
	isWorkspacePrivatePath,
	type WorkspaceLayout,
	type WorkspaceLayoutOverrides,
	type WorkspaceLayoutVersion,
} from "./workspace-layout";
export {
	type WorkspaceSource,
	type WorkspaceResolution,
	type ResolveWorkspacePathOptions,
	type WorkspaceFileSystem,
	type WorkspaceStartupPreflight,
	type WorkspaceStartupStatus,
	WORKSPACE_ENV_KEYS,
	formatWorkspacePreflightError,
	normalizeWorkspacePath,
	getWorkspaceConfigPath,
	readConfiguredWorkspacePath,
	writeConfiguredWorkspacePath,
	clearConfiguredWorkspacePath,
	preflightWorkspace,
	resolveWorkspacePath,
} from "./workspace";
export {
	search,
	vectorSearch,
	vectorSearchWithMetadata,
	keywordSearch,
	promptEntityPageSql,
	hybridSearch,
	cosineSimilarity,
	activeVectorProjectionTable,
	activeVectorSearchTables,
	buildFtsMatchQuery,
	type SearchOptions,
	type SearchResult,
	type VectorSearchOptions,
	type VectorSearchCompleteness,
	type VectorSearchResponse,
	type HybridSearchOptions,
} from "./search";
export {
	parseRememberResponse,
	type RememberResult,
	type SingleRememberResult,
	type ChunkedRememberResult,
} from "./remember";
export {
	applyRecallScoreThreshold,
	buildRecallRequestBody,
	buildRememberRequestBody,
	emptyHookRecallResponse,
	formatRecallText,
	normalizeStructuredMemoryPayload,
	parseRecallMeta,
	parseRecallPayload,
	partitionRecallRows,
	withHookRecallCompat,
} from "./recall";
export type {
	AggregateRecallMeta,
	AggregateRecallUsage,
	AggregateRecallUsageStage,
	RecallMeta,
	RecallPartitionableRow,
	RecallPayload,
	RecallRequestOptions,
	RecallRow,
	RecallSurface,
	RecallScoreFilterRow,
	RecallTemporalMeta,
	RecallTimeOptions,
	RememberRequestOptions,
	TemporalFacet,
} from "./recall";
export {
	createMemoriesFts,
	MEMORIES_FTS_TOKENIZER,
	memoriesFtsIntegrityIsComplete,
	memoriesFtsNeedsTokenizerRepair,
	readMemoriesFtsIndexRowCount,
	readMemoriesFtsIntegrity,
	readMemoriesFtsState,
	readMemoriesFtsSql,
	refreshMemoriesFtsState,
	recreateMemoriesFts,
	recreateMemoriesFtsSchema,
} from "./fts-schema";
export { migrate } from "./migrate";
export type { MigrationSource } from "./migrate";
export {
	detectSchema,
	detectSchemaType,
	ensureUnifiedSchema,
	initializeDatabaseSchema,
	ensureMigrationsTableSchema,
	UNIFIED_SCHEMA,
} from "./migration";
export type {
	SchemaType,
	SchemaInfo,
	MigrationResult,
} from "./migration";
export * from "./constants";
export {
	readScopeSql,
	readAudienceCoversSql,
	inFlightClassificationSql,
	isReadScope,
	localAllReadScope,
	requireReadScope,
	usesAdmissionShards,
} from "./read-scope";
export type { ReadScope, AgentReach } from "./read-scope";
export { SUPERSEDE_DETACHED_PREDECESSOR_SQL } from "./migrations/192-supersede-audience-records";
export {
	PROMPT_CONTEXT_CLOSE,
	PROMPT_CONTEXT_OPEN,
	PROMPT_CONTEXT_VERSION,
	PromptContextStreamScrubber,
	createPromptContext,
	hashPromptContext,
	normalizePromptContext,
	scrubPromptContext,
} from "./prompt-context";
export type { PromptContextEnvelope } from "./prompt-context";

export {
	SIGNET_GRAPHIQ_PLUGIN_ID,
	getPluginRegistryDir,
	getPluginRegistryPath,
	SIGNET_PLUGIN_REGISTRY_FILE,
	SIGNET_PLUGIN_REGISTRY_VERSION,
	SIGNET_SECRETS_PLUGIN_ID,
} from "./plugins";
export {
	disableGraphiqState,
	emptyGraphiqState,
	enableGraphiqState,
	getGraphiqProjectDbPath,
	getGraphiqStatePath,
	GRAPHIQ_DEFAULT_INSTALL_DIR,
	GRAPHIQ_SYNCED_VERSION,
	readGraphiqState,
	setGraphiqActiveProject,
	updateGraphiqActiveProject,
	writeGraphiqState,
} from "./graphiq";
export type {
	GraphiqIndexedProject,
	GraphiqPluginState,
	UpdateGraphiqActiveProjectInput,
} from "./graphiq";
export {
	SIGNET_GIT_ALLOWED_DIRECTORIES,
	SIGNET_GIT_ALLOWED_FILE_EXTENSIONS,
	SIGNET_GIT_PROTECTED_PATHS,
	SIGNET_GIT_TRACKED_PATHS,
	isSignetGitProtectedPath,
	isSignetGitTrackedPath,
	mergeSignetGitignoreEntries,
} from "./gitignore";
export {
	SIGNET_SOURCE_CHECKOUT_DIRNAME,
	SIGNET_SOURCE_REMOTE_URL,
	resolveWorkspaceSourceRepoPath,
	syncWorkspaceSourceRepoAsync,
	syncWorkspaceSourceRepo,
} from "./workspace-source-repo";
export type {
	WorkspaceSourceRepoLocalChanges,
	WorkspaceSourceRepoStatus,
	WorkspaceSourceRepoSyncOptions,
	WorkspaceSourceRepoSyncResult,
} from "./workspace-source-repo";
export {
	addDiscordSource,
	addGitHubSource,
	addImportedSource,
	addNotionSource,
	addObsidianSource,
	addWebSource,
	DEFAULT_DISCORD_DESKTOP_CACHE_PATH,
	DEFAULT_DISCORD_MAX_ATTACHMENT_TEXT_BYTES,
	DEFAULT_DISCORD_MAX_MESSAGES_PER_CHANNEL,
	DEFAULT_GITHUB_DOC_PATHS,
	DEFAULT_GITHUB_MAX_ITEMS_PER_REPO,
	DEFAULT_GITHUB_RESOURCE_TYPES,
	DEFAULT_GITHUB_RESOURCE_TYPES_NO_TOKEN,
	DEFAULT_OBSIDIAN_EXCLUDE_GLOBS,
	MAX_DISCORD_MAX_MESSAGES_PER_CHANNEL,
	MAX_DISCORD_MAX_ATTACHMENT_TEXT_BYTES,
	MAX_GITHUB_MAX_ITEMS_PER_REPO,
	DEFAULT_NOTION_MAX_PAGES,
	MAX_NOTION_MAX_PAGES,
	getAgentsDir,
	getSourcesConfigPath,
	loadSourcesConfig,
	markSourceIndexed,
	parseDiscordSettings,
	parseGitHubSettings,
	parseNotionSettings,
	parseWebSettings,
	normalizePublicWebUrl,
	notionSourceId,
	removeSource,
	removeSourceIfGeneration,
	saveSourcesConfig,
} from "./sources-config";
export type {
	AddDiscordSourceInput,
	AddGitHubSourceInput,
	AddImportedSourceInput,
	AddImportedSourceResult,
	AddNotionSourceInput,
	AddObsidianSourceInput,
	AddWebSourceInput,
	AddSourceResult,
	DiscordSourceSettings,
	DiscordSourceSyncMode,
	GitHubSourceResourceType,
	GitHubSourceSettings,
	GitHubSourceState,
	ImportedSourceDuplicateMode,
	NotionSourceSettings,
	RemoveSourceResult,
	SignetSourceEntry,
	SignetSourceKind,
	SignetSourceMode,
	SignetSourceProviderSettings,
	SignetSourcesConfig,
	WebSourceSettings,
} from "./sources-config";
export {
	LEGACY_OBSIDIAN_CHUNK_SOURCE_TYPE,
	SOURCE_CHUNK_SOURCE_TYPE,
} from "./source-substrate";
export type {
	SourceArtifactRecord,
	SourceCheckpointRecord,
	SourceContainerRecord,
	SourceFailureState,
	SourceProviderKind,
	SourceRecordKind,
	SourceRelationRecord,
	SourceSyncResult,
	SourceSyncStatus,
} from "./source-substrate";
export { collectExportData, serializeExportData, importBundle } from "./export";
export type {
	ExportOptions,
	ExportManifest,
	ExportData,
	ImportOptions,
	ImportInput,
	ExportImportResult,
} from "./export";
export { runMigrations, hasPendingMigrations, MIGRATIONS, LATEST_SCHEMA_VERSION } from "./migrations/index";
export { EVERYONE_GROUP_ID } from "./migrations/194-everyone-team";
export type { MigrationDb, Migration, MigrationProgress } from "./migrations/index";
export {
	IDENTITY_FILES,
	IDENTITY_PRESETS,
	IDENTITY_MODES,
	REQUIRED_IDENTITY_KEYS,
	OPTIONAL_IDENTITY_KEYS,
	loadIdentityFiles,
	loadIdentityFilesSync,
	hasValidIdentity,
	getMissingIdentityFiles,
	summarizeIdentity,
	readStaticIdentity,
	resolveIdentityModeFromConfig,
	loadIdentityMode,
	identityModeManagesFiles,
	identityModeReadsFiles,
	resolveSpecialIdentityFiles,
	resolveStartupIdentityFiles,
	resolveSessionStartTimeoutMs,
	resolveSessionStartTimeoutFromEnv,
	resolvePromptSubmitTimeoutMs,
	STATIC_IDENTITY_OFFLINE_STATUS,
	STATIC_IDENTITY_SESSION_START_TIMEOUT_STATUS,
	resolveAgentBasePath,
	resolveHermesHomePath,
	resolveHermesTarget,
	resolveHermesRepoPath,
	resolveKimiHomePath,
	resolveHermesRepoPluginPath,
	hermesAgentCandidateDirs,
} from "./identity";
export type {
	IdentityFileSpec,
	IdentityPresetName,
	IdentityMode,
	ResolvedIdentityMode,
	IdentityFileContext,
	IdentitySessionKind,
	IdentityContextFileEntry,
	IdentitySpecialFileEntry,
	IdentityPresetSpec,
	IdentityFile,
	IdentityMap,
	HermesTarget,
} from "./identity";
export {
	discoverAgents,
	scaffoldAgent,
	getAgentIdentityFiles,
	resolveAgentSkills,
	buildAgentMemoryConfig,
	resolveAgentMemoryPolicy,
	normalizeAgentRosterEntry,
} from "./agents";
export type { AgentRosterReadPolicy, NormalizedAgentRosterEntry, ResolvedAgentMemoryPolicy } from "./agents";
export {
	loadClawdhubLock,
	symlinkClaudeSkills,
	writeRegistry,
	unifySkills,
} from "./skills";
export type {
	SkillMeta,
	SkillSource,
	SkillRegistry,
	SkillsConfig,
	SkillsResult,
} from "./skills";
export { parseTranscriptSkills } from "./skill-transcript";
export type { ParsedSkillInvocation } from "./skill-transcript";
export {
	importMemoryLogs,
	chunkContent,
	chunkMarkdownHierarchically,
} from "./import";
export type {
	ImportResult,
	ChunkResult,
	ChunkOptions,
	HierarchicalChunk,
} from "./import";
export {
	buildSignetBlock,
	buildArchitectureDoc,
	stripSignetBlock,
	hasSignetBlock,
	extractSignetBlock,
	SIGNET_BLOCK_START,
	SIGNET_BLOCK_END,
} from "./markdown";
export {
	editYamlConfigFile,
	formatYaml,
	parseRuntimeYaml,
	parseSimpleYaml,
	parseYamlDocument,
	stringifyYamlDocument,
	type YamlConfigEditor,
} from "./yaml";
export {
	ROUTING_ACCOUNT_KINDS,
	ROUTING_TARGET_KINDS,
	ROUTING_EXECUTOR_KINDS,
	ROUTING_POLICY_MODES,
	ROUTING_PRIVACY_TIERS,
	ROUTING_REASONING_DEPTHS,
	ROUTING_COST_TIERS,
	ROUTING_OPERATION_KINDS,
	makeRoutingTargetRef,
	parseRoutingTargetRef,
	isLocalInferenceEndpoint,
	routingTargetLocality,
	routingTelemetryAttribution,
	parseRoutingConfig,
	validateRoutingReferences,
	allTargetRefs,
	configuredRoutingTargetRefs,
	resolveAcpxModelSelection,
	resolveRoutingDecision,
	parseLocalThinkingConfig,
	ROUTING_LOCAL_THINKING_FORMATS,
	ROUTING_THINKING_BUDGET_FIELDS,
} from "./routing";
export type {
	AcpxModelSelection,
	RoutingAccountKind,
	RoutingTargetKind,
	RoutingExecutorKind,
	RoutingPolicyMode,
	RoutingPrivacyTier,
	RoutingReasoningDepth,
	RoutingCostTier,
	RoutingOperationKind,
	RoutingTargetRef,
	RoutingPolicyId,
	RoutingAgentId,
	RouterError,
	RouterResult,
	RoutingValidationIssue,
	RoutingAccountConfig,
	RoutingModelConfig,
	RoutingTargetConfig,
	RoutingOpenRouterConfig,
	RoutingOpenRouterReasoningConfig,
	RoutingOpenRouterProviderConfig,
	RoutingOpenRouterMaxPriceConfig,
	RoutingLocalThinkingConfig,
	RoutingLocalThinkingFormat,
	RoutingThinkingBudgetField,
	RoutingPolicyConfig,
	RoutingTaskClassConfig,
	AgentRoutingConfig,
	RoutingWorkloadBinding,
	RoutingConfig,
	RoutingRuntimeState,
	RoutingRuntimeSnapshot,
	RouteRequest,
	RouteClassification,
	RouteCandidateTrace,
	RouteTrace,
	RouteDecision,
} from "./routing";
export {
	PIPELINE_CONFIG_FILES,
	findPipelineConfigFile,
	readPipelineConfigData,
	readPipelinePauseState,
	setPipelinePaused,
} from "./pipeline-pause";
export type { PipelineConfigData, PipelinePauseState } from "./pipeline-pause";
export {
	symlinkSkills,
	symlinkDir,
	type SymlinkOptions,
	type SymlinkResult,
} from "./symlinks";
export {
	parsePackageManagerUserAgent,
	detectAvailablePackageManagers,
	resolvePrimaryPackageManager,
	getSkillsRunnerCommand,
	getGlobalInstallCommand,
	resolveGlobalPackagePath,
	type PackageManagerFamily,
	type PackageManagerResolution,
	type PackageManagerCommand,
} from "./package-manager";
export {
	detectSignetInstallations,
	inactivePackageManagerInstallations,
	packageManagerRemovalCommand,
	type SignetInstallation,
	type SignetInstallationReport,
	type SignetInstallMethod,
	type SignetUpdateTarget,
} from "./signet-installation";
export { DAEMON_DERIVED_MEMORY_SOURCE_TYPES, isDaemonDerivedMemorySourceType } from "./memory-provenance";
export { SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES } from "./ontology-topology";
export {
	CONNECTOR_PROVIDERS,
	CONNECTOR_STATUSES,
	DOCUMENT_STATUSES,
	DOCUMENT_SOURCE_TYPES,
} from "./connector-types";
export type {
	ConnectorProvider,
	ConnectorStatus,
	DocumentStatus,
	DocumentSourceType,
	ConnectorConfig,
	SyncCursor,
	SyncResult,
	SyncError,
	ConnectorResource,
	ConnectorRuntime,
	DocumentRow,
	ConnectorRow,
} from "./connector-types";
export { parseTranscriptMessages, buildExportTranscriptRecord } from "./transcript-export";

export { parseAssistantChatEvent } from "./assistant-chat";
export type { AssistantChatEvent, AssistantChatMessage } from "./assistant-chat";
export {
	compartmentFor,
	compartmentForWrite,
	classificationsForWrite,
	type CompartmentWriteScope,
	ensureCompartmentShards,
	ftsShardTables,
	FTS_BASES,
	type FtsBase,
	withFtsAdmissionWrites,
	prepareFtsAdmissionWriter,
	hasPendingFtsAdmissionRepair,
	repairFtsAdmissionStepInTx,
	prepareFtsAdmissionFenceInTx,
	publishFtsAdmissionFenceInTx,
	cancelFtsAdmissionFenceInTx,
	selectShardTables,
	vecShardTables,
	vectorShardSwapStatements,
	syncEmbeddingCompartment,
	resetCompartmentVectorShards,
	resetVectorAdmissionProjection,
	cachedStatement,
	rebuildCompartmentFtsShards,
	missingCompartmentVectorSql,
	missingCompartmentVectorPredicate,
	deleteCompartmentVectors,
	inheritEmbeddingCompartment,
	prepareVectorAdmissionWriter,
	bindVectorAdmissionWriters,
	beginVectorAdmissionRepairInTx,
	stepVectorAdmissionRepairInTx,
	publishVectorAdmissionRepairInTx,
	cancelVectorAdmissionRepairInTx,
	repairVectorAdmissionStepInTx,
	vectorAdmissionProjectionReady,
	admittedVectorPartitions,
	VectorAdmissionLimitError,
	purgeFtsAgentPartitionsInTx,
} from "./compartment-shards";
export {
	ClassifiedDestinationError,
	withWritePrincipal,
	currentWritePrincipal,
	classifiedDestinationDenied,
	recordClassifiedDestination,
	type WritePrincipal,
} from "./write-principal";
import { COMPARTMENT_TABLES as HISTORICAL_COMPARTMENT_TABLES } from "./migrations/177-classifications";
export { backfillEvidenceCitations, configureEvidencePurgeConnection } from "./migrations/177-classifications";
export const COMPARTMENT_TABLES = [
	...HISTORICAL_COMPARTMENT_TABLES,
	"import_content_registry",
	"memories_cold",
	"entity_aliases",
	"memory_entity_mentions",
	"derived_memory_sources",
	"memory_history",
	"relations",
] as const;
