import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, isAbsolute, resolve } from "node:path";

const root = join(import.meta.dir, "..");
const core = join(root, "platform/core");
const target = process.env.SIGNET_CORE_TARGET;

function requiredRustVersion(): string {
	const toolchain = readFileSync(join(core, "rust-toolchain.toml"), "utf8");
	return /^\s*channel\s*=\s*"([^"]+)"/m.exec(toolchain)?.[1] ?? "the version in platform/core/rust-toolchain.toml";
}

function fail(message: string): never {
	console.error(`build-core-binding: ${message}`);
	process.exit(1);
}

function run(command: string, args: readonly string[], cwd: string, install: string): void {
	const result = spawnSync(command, [...args], { cwd, stdio: "inherit" });
	const printable = [command, ...args].join(" ");
	if (result.error) {
		const code = "code" in result.error ? result.error.code : undefined;
		if (code === "ENOENT") {
			fail(`could not find "${command}" on PATH (PATH=${process.env.PATH ?? ""}). ${install}`);
		}
		fail(`could not run \`${printable}\` in ${cwd}: ${result.error.message}. ${install}`);
	}
	if (result.status !== 0) {
		const reason = result.signal ? `was killed by ${result.signal}` : `exited with status ${result.status}`;
		fail(`\`${printable}\` ${reason} in ${cwd}. ${install}`);
	}
}

run(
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
	core,
	`Install Rust ${requiredRustVersion()} (rustup toolchain install ${requiredRustVersion()}), make sure ~/.cargo/bin is on PATH, then retry.`,
);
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
run(
	process.execPath,
	[
		"build",
		"--metafile=.bundle-inputs/bundle.json",
		join(core, "binding/index.ts"),
		join(core, "binding/generated/vocabulary.ts"),
		"--target=node",
		"--format=esm",
		"--external",
		"msgpackr",
		"--outdir",
		join(core, "binding/dist"),
	],
	join(core, "binding"),
	"Reinstall Bun, then retry.",
);
run(
	process.execPath,
	[join(root, "node_modules/typescript/bin/tsc"), "-p", join(core, "binding/tsconfig.build.json")],
	root,
	"Run bun install at the repository root to restore TypeScript, then retry.",
);
console.log(`Built Signet core addon: ${destination}`);
