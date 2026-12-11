import { spawnSync } from "node:child_process";
import { copyFileSync, renameSync, rmSync } from "node:fs";
import { join, isAbsolute, resolve } from "node:path";

const root = join(import.meta.dir, "..");
const core = join(root, "platform/core");
const target = process.env.SIGNET_CORE_TARGET;
const result = spawnSync(
	"cargo",
	[
		"build",
		"--release",
		"--locked",
		"-p",
		"signet-core-napi",
		"-p",
		"signet-core-ffi",
		...(target === undefined ? [] : ["--target", target]),
	],
	{ cwd: core, stdio: "inherit" },
);
if (result.status !== 0) process.exit(result.status ?? 1);
const platform = process.env.SIGNET_NATIVE_PLATFORM ?? `${process.platform}-${process.arch}`;
const suffix = platform.startsWith("linux-")
	? `${platform}-${target?.includes("musl") ? "musl" : "gnu"}`
	: platform.startsWith("win32-")
		? `${platform}-msvc`
		: platform;
const library = platform.startsWith("win32-")
	? "signet_core_napi.dll"
	: platform.startsWith("darwin-")
		? "libsignet_core_napi.dylib"
		: "libsignet_core_napi.so";
const configured = process.env.CARGO_TARGET_DIR;
const directory =
	configured === undefined ? join(core, "target") : isAbsolute(configured) ? configured : resolve(core, configured);
const source = join(directory, ...(target === undefined ? [] : [target]), "release", library);
const destination = join(core, "binding", `signet-core.${suffix}.node`);
const staged = `${destination}.${process.pid}.new`;
try {
	copyFileSync(source, staged);
	renameSync(staged, destination);
} finally {
	rmSync(staged, { force: true });
}
const binding = spawnSync(
	process.execPath,
	[
		"build",
		"--metafile=.bundle-inputs/bundle.json",
		join(core, "binding/index.ts"),
		"--target=node",
		"--format=esm",
		"--external",
		"msgpackr",
		"--outdir",
		join(core, "binding/dist"),
	],
	{ cwd: join(core, "binding"), stdio: "inherit" },
);
if (binding.status !== 0) process.exit(binding.status ?? 1);
const declarations = spawnSync(
	process.execPath,
	[join(root, "node_modules/typescript/bin/tsc"), "-p", join(core, "binding/tsconfig.build.json")],
	{ cwd: root, stdio: "inherit" },
);
if (declarations.status !== 0) process.exit(declarations.status ?? 1);
console.log(`Built Signet core addon: ${destination}`);
