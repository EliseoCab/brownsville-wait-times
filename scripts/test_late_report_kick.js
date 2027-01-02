#!/usr/bin/env node
/**
 * Tests for the :15 late-report Worker kick.
 * Each case names the regression it catches. No network.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LATE_REPORT_CRON,
  LATE_REPORT_REF,
  LATE_REPORT_WORKFLOW,
  githubApiHeaders,
  hasActiveLateReportRun,
  isLateReportCron,
  kickLateReportWorkflow,
  workflowDispatchUrl,
  workflowRunsUrl,
} from "../cloudflare/late-report/src/kick.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("late-report cron", () => {
  it("fires only at minute 15", () => {
    assert.equal(LATE_REPORT_CRON, "15 * * * *");
    assert.equal(isLateReportCron("15 * * * *"), true);
    assert.equal(isLateReportCron("*/30 * * * *"), false);
    assert.equal(isLateReportCron("0,30 * * * *"), false);
    assert.equal(isLateReportCron(""), false);
  });

  it("dispatches the late-report workflow on main, not the old freshness workflow", () => {
    assert.equal(LATE_REPORT_WORKFLOW, "check-cbp-late-report.yml");
    assert.equal(LATE_REPORT_REF, "main");
    assert.equal(
      workflowDispatchUrl(),
      "https://api.github.com/repos/EliseoCab/brownsville-wait-times/actions/workflows/check-cbp-late-report.yml/dispatches"
    );
    assert.match(workflowRunsUrl(), /check-cbp-late-report\.yml\/runs\?per_page=5$/);
    assert.doesNotMatch(workflowDispatchUrl(), /check-data-freshness/);
  });
});

describe("kickLateReportWorkflow", () => {
  it("does not call GitHub when GITHUB_DISPATCH_TOKEN is missing", async () => {
    const calls = [];
    const result = await kickLateReportWorkflow({}, (url) => {
      calls.push(url);
      throw new Error("fetch should not run");
    });
    assert.deepEqual(result, { ok: true, skipped: true, reason: "missing-token" });
    assert.equal(calls.length, 0);
  });

  it("does not start a second run while one is already active", async () => {
    const result = await kickLateReportWorkflow(
      { GITHUB_DISPATCH_TOKEN: "pat" },
      async () => ({
        ok: true,
        status: 200,
        json: async () => ({ workflow_runs: [{ status: "in_progress" }] }),
      })
    );
    assert.deepEqual(result, { ok: true, skipped: true, reason: "already-running" });
  });

  it("POSTs workflow_dispatch after a quiet runs list", async () => {
    const calls = [];
    const result = await kickLateReportWorkflow(
      { GITHUB_DISPATCH_TOKEN: "pat" },
      async (url, opts) => {
        calls.push({ url, opts });
        if (String(url).includes("/runs")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ workflow_runs: [{ status: "completed" }] }),
          };
        }
        return { ok: false, status: 204, text: async () => "" };
      }
    );
    assert.deepEqual(result, { ok: true, skipped: false, status: 204 });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].opts.method, "POST");
    assert.equal(calls[1].opts.body, JSON.stringify({ ref: "main" }));
    assert.equal(calls[1].opts.headers.Authorization, "Bearer pat");
    assert.equal(githubApiHeaders("pat").Authorization, "Bearer pat");
    assert.equal(hasActiveLateReportRun({ workflow_runs: [] }), false);
  });
});

describe("live workers stay isolated", () => {
  it("does not add the late-report check to bwt-updater, whose one cron is its own", () => {
    const toml = readFileSync(join(ROOT, "cloudflare/updater/wrangler.toml"), "utf8");
    assert.deepEqual(toml.match(/^crons\s*=.*$/gm), ['crons = ["0,5,10,15,20,30,45 * * * *"]']);
    assert.doesNotMatch(toml, /late-report/);
  });

  it("does not change the backup brownsville-bwt worker schedule file for this alert", () => {
    const toml = readFileSync(join(ROOT, "worker/wrangler.toml"), "utf8");
    assert.match(toml, /name = "brownsville-bwt"/);
    assert.doesNotMatch(toml, /late-report/);
  });
});
