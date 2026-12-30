# AGENTS.md: how to work on brownsville-wait-times (BWt)

Project rules and the task queue are in `.cursor/RULES.md` and `.cursor/QUEUE.md`. Read them first. This file holds the code review process.

## Code review (seven steps)

Every change from Grok, Antigravity, Claude or anyone else goes through these seven steps before it merges. Agents run the same steps on their own work before they mark a task done.

1. **Start from the task and the mission.** Read the task file and the site's mission. The change must do what the task asks and serve the mission, nothing more.
2. **Branch from current main.** The branch starts from the latest `main`. It changes only the files the task needs.
3. **Review the diff by risk** (rule effective 14 Dec 2026):
   - **ROUTINE** changes are copy, styling, layout, new pages and small bug fixes. Do NOT read the diff line by line. Trust CI (tests run with `TZ=UTC`, TruffleHog, protected-file and `.env`/`.db` blocks, the `?v=` cache-buster check) and Playwright. Skim the diff only to confirm it touches just the task's files and nothing else.
   - **RISKY** changes are logins/auth, payments, server or deploy settings, data deletion or migrations, secrets or env handling, and anything behind a feature flag. Read every diff line for edge cases: empty DB, bad data, similar names, time zones, near midnight or scheduled jobs, mobile vs desktop. Risky changes still go behind an off-by-default feature flag.
   - If you can't tell whether a change is routine or risky, treat it as **RISKY**.
   - Every review report labels the change **ROUTINE** or **RISKY** and says why.
4. **Tests are green, and CI is kept trustworthy.**
   - Every new behavior gets its own test. If it is visible on the page, it also gets a Playwright test.
   - Never weaken, skip or delete a test. No time- or date-dependent tests.
   - If a routine change has no test that would catch it breaking, add one before merging.
5. **Check what differs on the live server before merge.** This covers config kept outside the repo, new settings or env values, and `?v=` cache-buster versions.
6. **Approve and merge in a quiet time, or send it back with exact fixes.** Say which file, which line and what to change.
7. **Check the live site after deploy.** Log any server change.

> Note (30 Dec 2026): CI runs every `scripts/e2e/*.playwright.mjs` file on each pull request in the `ci-browser-tests` job. These tests cover only what they check. A visible change they do not cover still needs its own browser test before merging.
