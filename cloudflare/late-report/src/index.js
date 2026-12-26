// bwt-late-report: cron-only Worker. At minute 15 it asks GitHub Actions
// to check CBP's raw Brownsville RSS. It never writes site wait-time KV.
import { isLateReportCron, kickLateReportWorkflow } from "./kick.js";

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async function () {
        if (!isLateReportCron(event && event.cron)) {
          console.log("late-report skipped: unexpected cron", event && event.cron);
          return;
        }
        try {
          const kick = await kickLateReportWorkflow(env);
          if (kick.skipped) {
            console.log("late-report kick skipped:", kick.reason);
          } else if (!kick.ok) {
            console.log("late-report kick failed:", kick.status, kick.error);
          } else {
            console.log("late-report dispatched check-cbp-late-report.yml");
          }
        } catch (err) {
          console.log("late-report kick error:", err && err.message ? err.message : err);
        }
      })()
    );
  },
};
