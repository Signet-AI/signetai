import type { SetupDetection } from "../lib/setup-detection.js";
import type { HarnessChoice, OpenClawRuntimeChoice } from "./setup-shared.js";

export interface SetupWizardOptions {
	host?: boolean;
	port?: string;

	publicUrl?: string;
	path?: string;
	nonInteractive?: boolean;
	name?: string;
	description?: string;
	deploymentType?: string;
	networkMode?: string;
	harness?: string[];
	embeddingProvider?: string;
	embeddingModel?: string;
	extractionProvider?: string;
	extractionModel?: string;
	extractionEndpoint?: string;
	aggregateRecallProvider?: string;
	aggregateRecallModel?: string;
	aggregateRecallEndpoint?: string;
	skipGit?: boolean;
	openDashboard?: boolean;
	openclawRuntimePath?: string;
	configureOpenclawWorkspace?: boolean;
	allowUnprotectedWorkspace?: boolean;
	createLocalBackup?: boolean;
	disableSignetSecrets?: boolean;
	withGraphiq?: boolean;
	disableGraphiq?: boolean;
	identityPreset?: string;
	identityMode?: string;
	schema?: boolean;
	file?: string;
	json?: string;
	dryRun?: boolean;
	enableDreaming?: boolean;
	agent?: string[];
	remoteUrl?: string;
	obsidianSource?: string[];
}

export interface SetupDeps {
	readonly AGENTS_DIR: string;
	readonly DEFAULT_PORT: number;
	readonly configureHarnessHooks: (
		harness: string,
		basePath: string,
		options?: {
			configureOpenClawWorkspace?: boolean;
			openclawRuntimePath?: OpenClawRuntimeChoice;
		},
	) => Promise<void>;
	readonly copyDirRecursive: (src: string, dest: string) => void;
	readonly detectedHarnesses: () => Promise<readonly HarnessChoice[]>;
	readonly detectExistingSetup: (basePath: string) => SetupDetection;
	readonly gitAddAndCommit: (dir: string, message: string) => Promise<boolean>;
	readonly getTemplatesDir: () => string;
	readonly gitInit: (dir: string) => Promise<boolean>;
	readonly importFromGitHub: (basePath: string) => Promise<void>;
	readonly isDaemonRunning: () => Promise<boolean>;
	readonly isGitRepo: (dir: string) => boolean;
	readonly launchDashboard: (options: { path?: string }) => Promise<void>;
	readonly normalizeAgentPath: (pathValue: string) => string;
	readonly normalizeChoice: <T extends string>(value: unknown, allowed: readonly T[]) => T | null;
	readonly normalizeStringValue: (value: unknown) => string | null;
	readonly parseIntegerValue: (value: unknown) => number | null;
	readonly parseSearchBalanceValue: (value: unknown) => number | null;
	readonly showStatus: (options: { path?: string; json?: boolean }) => Promise<void>;
	readonly signetLogo: () => string;
	readonly signetBanner: () => string;
	readonly startDaemon: typeof import("../lib/runtime.js").startDaemon;
	readonly getSkillsSourceDir: () => string;
	readonly syncBuiltinSkills: (
		skillsSourceDir: string,
		basePath: string,
	) => { installed: string[]; updated: string[]; skipped: string[] };
	readonly syncNativeEmbeddingModel: (
		basePath: string,
	) => Promise<{ readonly status: "updated" | "current" | "skipped" | "error"; readonly message: string }>;
	readonly loadConfiguredHarnesses?: (basePath: string) => readonly string[];
}
