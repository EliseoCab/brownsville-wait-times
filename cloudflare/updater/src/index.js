// bwt-updater: replaces the GitHub Actions "Update CBP wait times" workflow.
// Cron fetches both CBP feeds, validates them, and writes to KV only on success.
import { buildFields, applyFields, MARKERS } from "../../shared/bake.js";

const BWT_URL = "https://bwt.cbp.gov/api/bwtRss/HTML/44,43/42,45,44,43/42,45,43";
const ALL_URL = "https://bwt.cbp.gov/xml/bwt.xml";

async function fetchValid(url, needle) {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": "bwt-updater (brownsvillewaittimes.com)" } });
      if (r.ok) {
        const text = await r.text();
        if (text.includes(needle)) return text;
      }
    } catch (_) { /* retry */ }
    await new Promise((res) => setTimeout(res, 3000));
  }
  return null;
}

export async function refresh(env) {
  const kv = env.BWT_KV;
  const log = { bwt: "skipped", all: "skipped" };

  const xml = await fetchValid(BWT_URL, "<item>");
  if (xml) {
    let fields = null;
    try { fields = buildFields(xml); } catch (e) { log.bwt = "bake-error " + e.message; }
    // Only accept the main feed if the bake produced real fields.
    if (fields && fields.asof !== "—") {
      const prev = await kv.get("bwt.xml");
      if (prev !== xml) {
        await kv.put("bwt.xml", xml);
        await kv.put("fields", JSON.stringify(fields));
        log.bwt = "updated";
      } else log.bwt = "unchanged";
      await kv.put("last-fetch", new Date().toISOString().replace(/\.\d+Z$/, "Z"));
    } else if (!log.bwt.startsWith("bake-error")) log.bwt = "rejected (no parsable stamp)";
  } else log.bwt = "fetch-failed (kept previous)";

  const all = await fetchValid(ALL_URL, "<port>");
  if (all) {
    const prev = await kv.get("bwt-all.xml");
    if (prev !== all) { await kv.put("bwt-all.xml", all); log.all = "updated"; }
    else log.all = "unchanged";
  } else log.all = "fetch-failed (kept previous)";

  await kv.put("last-run", JSON.stringify({ at: new Date().toISOString(), ...log }));
  console.log(JSON.stringify(log));
  return log;
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(refresh(env));
  },
};
