import { BaseConnector, type InstallResult, type UninstallResult, type CleanConfig } from "@signet/connector-base";
export declare function resolveHome(env?: NodeJS.ProcessEnv): string;
export declare class ForgeConnector extends BaseConnector {
    readonly name = "ForgeCode";
    readonly harnessId = "forge";
    installHome(): string;
    getIconAsset(): string;
    protected getForgeHome(): string;
    getConfigPath(): string;
    getConfigPaths(): readonly string[];
    isDetected(): boolean;
    install(basePath: string): Promise<InstallResult>;
    protected configCleaners(): Readonly<Record<string, CleanConfig>>;
    protected removeSignatures(): UninstallResult;
    isInstalled(): boolean;
    static isHarnessInstalled(): boolean;
    identityTarget(): string;
    private getMcpConfigPath;
}
export declare const forgeConnector: ForgeConnector;
export default ForgeConnector;
//# sourceMappingURL=index.d.ts.map