import { describe, expect, test } from "bun:test";
import { USERNAME_HELP } from "@signet/core/username";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	CONVERT_COMMAND,
	ConversionProgress,
	ConvertForm,
	IDLE_PROGRESS,
	LabelingRows,
	OrganizationConvertSlot,
	progressSteps,
} from "./organization-convert-slot";

const status = {
	jobId: "job_1",
	status: "running",
	phase: "labeling",
	mode: "team",
	modeApplied: true,
	error: "labeling_failed",
	labeling: {
		done: false,
		pending: 0,
		failed: 1,
		complete: 1,
		agents: [
			{ agentId: "default", status: "complete", labeled: 31, error: null },
			{ agentId: "research", status: "failed", labeled: 0, error: "disk full" },
		],
	},
};

describe("convert to organization settings", () => {
	test("explains what changes, offers the terminal command and promises no restart", () => {
		const html = renderToStaticMarkup(createElement(OrganizationConvertSlot));
		expect(html).toContain("Turn this Signet into an organization");
		expect(html).toContain(CONVERT_COMMAND);
		expect(html).toContain("signet org convert --revert");
		expect(html).toContain("private to you");
		expect(html).toContain("Nothing needs a restart.");
		expect(html).not.toContain("Restarts Signet");
	});

	test("asks for a username with the sign-in rule, a separate display name and the host suggestion", () => {
		const html = renderToStaticMarkup(
			createElement(ConvertForm, {
				grant: { csrf: "t", suggestedUsername: "nicholai", suggestedDisplayName: "nicholai" },
				busy: false,
				error: null,
				onSubmit: () => undefined,
			}),
		);
		expect(html).toContain(">Username<");
		expect(html).toContain(USERNAME_HELP.replaceAll("'", "&#x27;"));
		expect(html).toContain(">Display name<");
		expect(html).toContain('value="nicholai"');
		expect(html).toContain("nicholai&#x27;s Signet");
	});

	test("labeling progress reports each agent honestly and offers a retry only after a failure", () => {
		const html = renderToStaticMarkup(createElement(LabelingRows, { status, onRetry: () => undefined }));
		expect(html).toContain("Done · 31 labeled");
		expect(html).toContain("Failed: disk full");
		expect(html).toContain("Retry labeling");
		const steps = progressSteps(status);
		expect(steps).toEqual({ snapshot: "done", account: "done", mode: "done", labeling: "failed" });
		const progress = renderToStaticMarkup(
			createElement(ConversionProgress, {
				progress: { ...IDLE_PROGRESS, status, steps },
				onRetry: () => undefined,
				retrying: false,
				onContinue: () => undefined,
			}),
		);
		expect(progress).not.toContain("Your organization is ready");
		expect(progressSteps({ ...status, modeApplied: false }).mode).toBe("failed");
	});
});
