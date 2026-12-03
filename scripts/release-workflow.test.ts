import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";

const root = join(import.meta.dir, "..");
const releaseText = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
const desktopText = readFileSync(join(root, ".github/workflows/desktop-build.yml"), "utf8");
const release = parse(releaseText);
const desktop = parse(desktopText);

test("directly executed release helpers remain committed executable", () => {
	const entries = execFileSync(
		"git",
		[
			"ls-files",
			"-s",
			"scripts/advance-npm-dist-tag.sh",
			"scripts/require-draft-release.sh",
			"scripts/retry-github-release.sh",
		],
		{ cwd: root, encoding: "utf8" },
	);
	expect(
		entries
			.trim()
			.split("\n")
			.map((line) => line.split(/\s+/)[0]),
	).toEqual(["100755", "100755", "100755"]);
});

test("Release is manual with exactly three channels and per-channel queueing", () => {
	expect(release.name).toBe("Release");
	expect(Object.keys(release.on)).toEqual(["workflow_dispatch"]);
	expect(Object.keys(release.on.workflow_dispatch.inputs)).toEqual(["channel"]);
	expect(release.on.workflow_dispatch.inputs.channel).toEqual({
		description: "Release channel",
		type: "choice",
		required: true,
		default: "check",
		options: ["check", "next", "stable"],
	});
	expect(release.concurrency).toEqual({ group: "release-${{ inputs.channel }}", "cancel-in-progress": false });
	expect(releaseText).not.toMatch(/^\s*push:/m);
	expect(releaseText).not.toMatch(/git (push|tag)\b/);
	for (const retired of [
		"resume_from_tag",
		"signing_preflight_only",
		"macos-signing-preflight",
		"RELEASE_PAT",
		"Check for code changes",
		"Sync with remote main",
		"Bump version",
		"Push version bump",
	])
		expect(releaseText).not.toContain(retired);
});

test("builds use the planned SHA and stamp before installing or building", () => {
	for (const name of ["build-native", "publish"]) {
		const steps = release.jobs[name].steps;
		const checkout = steps.find((step: { uses?: string }) => step.uses === "actions/checkout@v4");
		expect(checkout.with.ref).toBe("${{ needs.plan.outputs.sha }}");
		const stamp = steps.findIndex((step: { name?: string }) => step.name === "Stamp release version");
		const install = steps.findIndex((step: { name?: string }) => step.name === "Install dependencies");
		expect(stamp).toBeGreaterThan(0);
		expect(stamp).toBeLessThan(install);
		expect(steps[stamp].run).toContain('bun scripts/version-sync.ts --to "$RELEASE_VERSION"');
		expect(steps[stamp].run).toContain('if [ "$RELEASE_VERSION" !=');
	}
});

test("desktop is reusable without a tag trigger and check has no publication target", () => {
	expect(Object.keys(desktop.on).sort()).toEqual(["workflow_call", "workflow_dispatch"]);
	expect(Object.keys(desktop.on.workflow_call.inputs).sort()).toEqual(["ref", "release_tag", "version"]);
	expect(desktopText).not.toContain("startsWith(github.ref");
	expect(desktopText).not.toContain("GITHUB_REF_NAME");
	expect(release.jobs.desktop.needs).toBe("plan");
	expect(release.jobs.desktop.uses).toBe("./.github/workflows/desktop-build.yml");
	expect(release.jobs.desktop.secrets).toBe("inherit");
	expect(release.jobs.desktop.with.ref).toBe("${{ needs.plan.outputs.sha }}");
	expect(release.jobs.desktop.with.version).toBe("${{ needs.plan.outputs.version }}");
	expect(release.jobs.desktop.with.release_tag).toBe(
		"${{ inputs.channel != 'check' && needs.plan.outputs.tag || '' }}",
	);
	expect(desktop.jobs.build.steps[0].with.ref).toBe("${{ inputs.ref || github.sha }}");
	expect(desktopText).toContain('bun scripts/version-sync.ts --to "$RELEASE_VERSION"');
});

test("publication stages npm behind all builds and assets before finalizing then moving tags", () => {
	expect(release.jobs.publish.needs).toEqual(["plan", "build-native", "desktop"]);
	expect(release.jobs.publish.if).toBe("inputs.channel != 'check'");
	const names = release.jobs.publish.steps.map((step: { name?: string }) => step.name);
	const order = [
		"Verify all release assets",
		"Verify macOS update manifest",
		"Pack native npm release assets",
		"Validate publish manifests",
		"Stage scoped npm packages",
		"Publish npm packages",
		"Finalize GitHub release",
	];
	let previous = -1;
	for (const name of order) {
		const index = names.indexOf(name);
		expect(index).toBeGreaterThan(previous);
		previous = index;
	}
	const upload = release.jobs["build-native"].steps.find(
		(step: { name?: string }) => step.name === "Upload to release",
	);
	expect(upload.if).toBe("inputs.channel != 'check'");
	expect(upload.run.indexOf("scripts/require-draft-release.sh")).toBeGreaterThan(-1);
	expect(upload.run.indexOf("scripts/require-draft-release.sh")).toBeLessThan(upload.run.indexOf("gh release upload"));
	for (const step of [...desktop.jobs.build.steps, ...desktop.jobs["publish-mac-update-manifest"].steps].filter(
		(step: { run?: string }) => step.run?.includes("gh release upload"),
	))
		expect(step.run.indexOf("scripts/require-draft-release.sh")).toBeLessThan(step.run.indexOf("gh release upload"));
	expect(release.jobs.promote.concurrency).toEqual({ group: "release-promote", "cancel-in-progress": false });
	expect(releaseText).not.toContain("Wait for desktop release assets");
	expect(releaseText).not.toContain("sleep 30");
	expect(releaseText).toContain("--prerelease=false --latest");
	expect(releaseText).toContain("--prerelease --latest=false");
	const publish = release.jobs.publish.steps.find(
		(step: { name?: string }) => step.name === "Publish npm packages",
	).run;
	expect(publish).toContain("npm publish --tag release-staging");
	expect(publish).not.toContain("dist-tag");
	expect(release.jobs.publish.steps[1].name).toBe("Refuse a published release");
	expect(names.at(-1)).toBe("Finalize GitHub release");
	expect(release.jobs.promote.needs).toEqual(["plan", "publish"]);
	expect(release.jobs.promote.env.PACKAGES).toBe("${{ needs.publish.outputs.packages }}");
	const advance = release.jobs.promote.steps.find(
		(step: { name?: string }) => step.name === "Advance npm channels",
	).run;
	expect(advance).toContain('scripts/advance-npm-dist-tag.sh "${package_name}" "${NEW_VERSION}" latest');
	expect(advance).toContain('scripts/advance-npm-dist-tag.sh "${package_name}" "${NEW_VERSION}" next');
	expect(advance).not.toContain("dist-tag rm");
});

test("a release with high or critical advisories in shipped bundles cannot publish", () => {
	const steps = release.jobs["build-native"].steps;
	const names = steps.map((step: { name?: string }) => step.name);
	const audit = steps.find((step: { name?: string }) => step.name === "Audit shipped dependencies");
	expect(audit.if).toBe("matrix.platform == 'linux-x64'");
	expect(audit.run).toContain("bun scripts/sbom.ts generate dist/native/signetai-sbom.cdx.json");
	expect(audit.run).toContain("bun scripts/sbom.ts audit dist/native/signetai-sbom.cdx.json");
	expect(names.indexOf("Audit shipped dependencies")).toBeGreaterThan(names.indexOf("Build native Signet binary"));
	expect(names.indexOf("Audit shipped dependencies")).toBeLessThan(names.indexOf("Upload to release"));
	expect(release.jobs.publish.needs).toContain("build-native");
	const download = release.jobs.publish.steps.find(
		(step: { name?: string }) => step.name === "Download native release assets",
	).run;
	expect(download).toContain("--pattern signetai-sbom.cdx.json --output dist/signetai/sbom.cdx.json");
	const verify = release.jobs.publish.steps.find(
		(step: { name?: string }) => step.name === "Verify all release assets",
	).run;
	expect(verify).toContain("signetai-sbom.cdx.json");
	const publishNames = release.jobs.publish.steps.map((step: { name?: string }) => step.name);
	const match = publishNames.indexOf("Verify shipped dependencies match the audited SBOM");
	expect(release.jobs.publish.steps[match].run).toBe(
		"bun scripts/sbom.ts verify dist/signetai/sbom.cdx.json daemon dashboard signet-mcp daemon-js-vendor",
	);
	expect(match).toBeGreaterThan(publishNames.indexOf("Generate and upload native manifest"));
	expect(match).toBeLessThan(publishNames.indexOf("Publish npm packages"));
	const wrapper = JSON.parse(readFileSync(join(root, "dist/signetai/package.json"), "utf8"));
	expect(wrapper.files).toContain("sbom.cdx.json");
});

test("Docker publishes from the finalized tag through Release, not a tag push", () => {
	const text = readFileSync(join(root, ".github/workflows/docker-image.yml"), "utf8");
	const docker = parse(text);
	expect(Object.keys(docker.on).sort()).toEqual(["workflow_call", "workflow_dispatch"]);
	expect(docker.jobs.publish.steps[0].with.ref).toBe("v${{ inputs.version }}");
	expect(text).not.toContain("github.ref_name");
	expect(release.jobs.docker.needs).toEqual(["plan", "publish"]);
	expect(release.jobs.docker.if).toBe("inputs.channel != 'check'");
	expect(release.jobs.docker.uses).toBe("./.github/workflows/docker-image.yml");
	expect(release.jobs.docker.with.version).toBe("${{ needs.plan.outputs.version }}");
	expect(release.jobs.docker.permissions).toEqual({ contents: "read", packages: "write" });
	expect(docker.jobs.publish.concurrency).toEqual({
		group: "docker-image-publish",
		"cancel-in-progress": false,
		queue: "max",
	});
	const meta = docker.jobs.publish.steps.find((step: { id?: string }) => step.id === "meta").with;
	expect(meta.tags).toContain("type=raw,value=next,enable=${{ steps.floating.outputs.next }}");
	expect(meta.labels.trim()).toBe("org.opencontainers.image.version=${{ inputs.version }}");
	const dockerSteps = docker.jobs.publish.steps.map((step: { name?: string }) => step.name);
	const stamp = docker.jobs.publish.steps.find((step: { name?: string }) => step.name === "Stamp release version");
	const nativeStamp = release.jobs["build-native"].steps.find(
		(step: { name?: string }) => step.name === "Stamp release version",
	);
	expect(stamp.run).toBe(nativeStamp.run);
	expect(stamp.env.RELEASE_VERSION).toBe("${{ inputs.version }}");
	expect(dockerSteps.indexOf("Stamp release version")).toBeGreaterThan(0);
	expect(dockerSteps.indexOf("Stamp release version")).toBeLessThan(dockerSteps.indexOf("Build and push"));
});

const curlStub = `#!/usr/bin/env bash
out=""; write=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    -w) write=$2; shift 2 ;;
    -H) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
code=200
case "$url" in
  *ghcr.io/token*) body='{"token":"anonymous"}' ;;
  */manifests/next) code=$NEXT_STATUS; body='{"manifests":[{"platform":{"os":"unknown","architecture":"unknown"},"digest":"sha256:att"},{"platform":{"os":"linux","architecture":"amd64"},"digest":"sha256:amd"}]}' ;;
  */manifests/sha256:amd) body='{"config":{"digest":"sha256:cfg"}}' ;;
  */blobs/sha256:cfg) body="{\\"config\\":{\\"Labels\\":{\\"org.opencontainers.image.version\\":\\"$NEXT_VERSION\\"}}}" ;;
  *) exit 22 ;;
esac
if [ -n "$out" ]; then printf '%s' "$body" > "$out"; else printf '%s' "$body"; fi
if [ -n "$write" ]; then printf '%s' "$code"; fi
`;

function decideFloatingTags(input: {
	readonly version: string;
	readonly latest: string;
	readonly nextStatus: number;
	readonly nextVersion: string;
}): { readonly status: number; readonly outputs: Readonly<Record<string, string>> } {
	const docker = parse(readFileSync(join(root, ".github/workflows/docker-image.yml"), "utf8"));
	const step = docker.jobs.publish.steps.find((entry: { id?: string }) => entry.id === "floating");
	const dir = mkdtempSync(join(tmpdir(), "docker-floating-"));
	try {
		const bin = join(dir, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "curl"), curlStub, { mode: 0o755 });
		writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\nprintf '%s\\n' "${input.latest}"\n`, { mode: 0o755 });
		const output = join(dir, "output");
		writeFileSync(output, "");
		const result = spawnSync("bash", ["-c", step.run], {
			env: {
				PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
				VERSION: input.version,
				STABLE: String(!input.version.includes("-")),
				GITHUB_REPOSITORY: "Signet-AI/signetai",
				GITHUB_OUTPUT: output,
				RUNNER_TEMP: dir,
				NEXT_STATUS: String(input.nextStatus),
				NEXT_VERSION: input.nextVersion,
			},
			encoding: "utf8",
		});
		const outputs = Object.fromEntries(
			readFileSync(output, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => line.split("=")),
		);
		return { status: result.status ?? -1, outputs };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("Docker moves the next image tag forward only, from both channels", () => {
	expect(decideFloatingTags({ version: "1.0.2-next.5", latest: "v1.0.1", nextStatus: 404, nextVersion: "" })).toEqual({
		status: 0,
		outputs: { move: "false", next: "true" },
	});
	expect(
		decideFloatingTags({ version: "1.0.2-next.6", latest: "v1.0.1", nextStatus: 200, nextVersion: "1.0.2-next.5" }),
	).toEqual({ status: 0, outputs: { move: "false", next: "true" } });
	expect(
		decideFloatingTags({ version: "1.0.2-next.4", latest: "v1.0.1", nextStatus: 200, nextVersion: "1.0.2-next.5" }),
	).toEqual({ status: 0, outputs: { move: "false", next: "false" } });
	expect(
		decideFloatingTags({ version: "1.0.2", latest: "v1.0.2", nextStatus: 200, nextVersion: "1.0.2-next.5" }),
	).toEqual({ status: 0, outputs: { move: "true", next: "true" } });
	expect(
		decideFloatingTags({ version: "1.0.2", latest: "v1.0.2", nextStatus: 200, nextVersion: "1.1.0-next.3" }),
	).toEqual({ status: 0, outputs: { move: "true", next: "false" } });
	expect(
		decideFloatingTags({ version: "1.0.2-next.5", latest: "v1.0.1", nextStatus: 500, nextVersion: "" }).status,
	).not.toBe(0);
	expect(
		decideFloatingTags({ version: "1.0.2-next.5", latest: "v1.0.1", nextStatus: 200, nextVersion: "" }).status,
	).not.toBe(0);
});

test("rollback admits only plain published non-draft releases and moves next only forward", () => {
	const text = readFileSync(join(root, ".github/workflows/promote-release.yml"), "utf8");
	expect(parse(text).name).toBe("Point Stable at Release");
	expect(text).toContain("--json isDraft");
	expect(text).toContain('"${draft}" != "false"');
	expect(text).not.toContain("(-[0-9A-Za-z.-]+)");
	expect(text).not.toMatch(/dist-tag add .* next/);
	expect(text).toContain('scripts/advance-npm-dist-tag.sh "${package}" "${VERSION}" next');
	expect(text).not.toContain("dist-tag rm");
	expect(text.indexOf("--json isDraft")).toBeLessThan(text.indexOf("npm dist-tag add"));
});
