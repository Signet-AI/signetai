export function nativeWorkerBootstrap(
	entry: string,
	registryModule: string,
	nativeAddons: readonly { readonly name: string; readonly contentBase64: string }[],
): string {
	return `import { registerNativeAssets, materializeEmbeddedNativeAddon } from ${JSON.stringify(registryModule)};\nregisterNativeAssets({ nativeAddons: ${JSON.stringify(nativeAddons)} });\nconst coreAddon = materializeEmbeddedNativeAddon("signet-core");\nif (coreAddon !== null) process.env.SIGNET_CORE_NATIVE_MODULE_PATH = coreAddon;\nawait import(${JSON.stringify(entry)});\n`;
}
