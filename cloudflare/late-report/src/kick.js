/**
 * Hourly :15 kick for the late CBP wait-time report check.
 *
 * bwt-updater runs every 30 minutes and does not fire at :15. This Worker
 * only workflow_dispatches the GitHub Action that reads CBP's raw feed.
 * It does not write site KV and does not change bwt-updater.
 *
 * Secret: GITHUB_DISPATCH_TOKEN (never commit a token).
 */

export const LATE_REPORT_CRON = "15 * * * *";
export const GITHUB_OWNER = "EliseoCab";
export const GITHUB_REPO = "brownsville-wait-times";
export const LATE_REPORT_WORKFLOW = "check-cbp-late-report.yml";
export const LATE_REPORT_REF = "main";

const ACTIVE_RUN_STATUSES = {
  queued: true,
  in_progress: true,
  waiting: true,
  pending: true,
  requested: true,
};

export function isLateReportCron(cron) {
  return String(cron || "") === LATE_REPORT_CRON;
}

export function workflowDispatchUrl() {
  return (
    "https://api.github.com/repos/" +
    GITHUB_OWNER +
    "/" +
    GITHUB_REPO +
    "/actions/workflows/" +
    encodeURIComponent(LATE_REPORT_WORKFLOW) +
    "/dispatches"
  );
}

export function workflowRunsUrl() {
  return (
    "https://api.github.com/repos/" +
    GITHUB_OWNER +
    "/" +
    GITHUB_REPO +
    "/actions/workflows/" +
    encodeURIComponent(LATE_REPORT_WORKFLOW) +
    "/runs?per_page=5"
  );
}

export function githubApiHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: "Bearer " + token,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent":
      "bwt-late-report/1.0 (+https://github.com/" + GITHUB_OWNER + "/" + GITHUB_REPO + ")",
  };
}

export function hasActiveLateReportRun(runsJson) {
  const runs = (runsJson && runsJson.workflow_runs) || [];
  for (let i = 0; i < runs.length; i++) {
    const status = runs[i] && runs[i].status;
    if (status && ACTIVE_RUN_STATUSES[status]) return true;
  }
  return false;
}

/**
 * POST workflow_dispatch for the late-report workflow.
 * Skips when the secret is missing or a run is already active.
 */
export async function kickLateReportWorkflow(env, fetchImpl) {
  const fetchFn = fetchImpl || fetch;
  const token = env && env.GITHUB_DISPATCH_TOKEN;
  if (!token) {
    return { ok: true, skipped: true, reason: "missing-token" };
  }

  try {
    const listRes = await fetchFn(workflowRunsUrl(), {
      method: "GET",
      headers: githubApiHeaders(token),
    });
    if (listRes.ok) {
      const runsJson = await listRes.json();
      if (hasActiveLateReportRun(runsJson)) {
        return { ok: true, skipped: true, reason: "already-running" };
      }
    }
  } catch (_) {
    // Listing is best-effort. Still dispatch so a stall is not left silent.
  }

  const res = await fetchFn(workflowDispatchUrl(), {
    method: "POST",
    headers: Object.assign({ "Content-Type": "application/json" }, githubApiHeaders(token)),
    body: JSON.stringify({ ref: LATE_REPORT_REF }),
  });

  if (res.status === 204 || res.ok) {
    return { ok: true, skipped: false, status: res.status };
  }

  let detail = "";
  try {
    detail = await res.text();
  } catch (_) {
    /* ignore */
  }
  return {
    ok: false,
    skipped: false,
    status: res.status,
    error: String(detail || "").slice(0, 200),
  };
}
