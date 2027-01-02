// Per bridge, the newest CBP report from CBP's JSON API or its RSS. Used by the bwt-updater Worker and by the backup
// Worker (worker/), so both give the same answer.
// A JSON port is rewritten as an RSS <item>, so the baker and the homepage read it with the parser they already have.
import { bridgeWaits, escapeHtml, parseBridgeItems, plainText, unescapeHtml } from "./bake.js";

export const API_URL = "https://bwt.cbp.gov/api/bwtnew";
const HOUR = 60 * 60 * 1000; // Chicago is a whole number of hours from UTC, so hour starts line up
// [CBP port_number, the name CBP's RSS uses]
const PORTS = {
  bm: ["535501", "B&M"],
  gateway: ["535504", "Gateway"],
  veterans: ["535502", "Veterans International"],
  los_indios: ["535503", "Los Indios"],
};
const ITEM_RE = /<item>.*?<\/item>/gis;
const SECTIONS = [
  ["Commercial Vehicles", "commercial_vehicle_lanes", { "General Lanes": "standard_lanes", "Fast Lanes": "FAST_lanes" }],
  ["Passenger Vehicles", "passenger_vehicle_lanes",
    { "General Lanes": "standard_lanes", "Sentri Lanes": "NEXUS_SENTRI_lanes", "Ready Lanes": "ready_lanes" }],
  ["Pedestrian", "pedestrian_lanes", { "General Lanes": "standard_lanes", "Ready Lanes": "ready_lanes" }],
];

const EMPTY_RSS = "<?xml version='1.0' encoding='UTF-8'?><rss version='2.0'><channel><title>CBP Border Wait Times</title></channel></rss>";

const hourStart = (now) => now - (now % HOUR);
const isNumber = (v) => /^\d+$/.test(String(v ?? ""));

function laneText(lane) {
  if (!lane) return "N/A";
  if (isNumber(lane.delay_minutes)) {
    const open = isNumber(lane.lanes_open) ? ` ${lane.lanes_open} lane(s) open` : "";
    return `${escapeHtml(lane.update_time || "")} ${lane.delay_minutes} min delay${open}`;
  }
  // "delay" or "no delay" without minutes says nothing usable.
  return /delay/i.test(lane.operational_status || "") ? "Update Pending" : escapeHtml(lane.operational_status || "N/A");
}

function portItem(port, name) {
  let body = `Hours: ${escapeHtml(port.hours || "")} <br/> Date: ${escapeHtml(port.date || "")} <br/> `;
  for (const [title, group, lanes] of SECTIONS) {
    const g = port[group];
    if (!g || !isNumber(g.maximum_lanes)) continue; // RSS leaves out sections the bridge does not have
    body += `<h4><b> ${title} </b></h4>  Maximum Lanes: ${g.maximum_lanes} <br/>`;
    for (const [name, key] of Object.entries(lanes)) body += `${name}: ${laneText(g[key])}  <br/>`;
  }
  const notice = unescapeHtml(port.construction_notice).replace(/<!\[CDATA\[|\]\]>|<[^>]+>/g, "").trim();
  if (notice) body += `<b>Border Notice: </b>${escapeHtml(notice)}`;
  return `<item><title>Brownsville - ${escapeHtml(name)}</title><description>${body}</description></item>`;
}

// CBP JSON text -> { bm: "<item>…", … }. Throws when it is not CBP's port list.
export function apiItems(text) {
  const ports = JSON.parse(text);
  const out = {};
  for (const [id, [number, name]] of Object.entries(PORTS)) {
    const port = Array.isArray(ports) && ports.find((p) => p && String(p.port_number) === number);
    // Without the vehicle lanes the entry is incomplete; RSS is better than a bridge with no vehicle wait.
    if (port && port.passenger_vehicle_lanes?.standard_lanes) out[id] = portItem(port, name);
  }
  if (!Object.keys(out).length) throw new Error("no Brownsville ports");
  return out;
}

// When a report applies, in ms. null: no time on it (closed or pending). undefined: a time we do not trust.
function reportMs(stamps, now) {
  if (!stamps.length) return null;
  const ms = Math.max(...stamps);
  const ahead = ms - now;
  // At 11:15 pm an early "12:00 am" can still sit under today's Date line; it is the coming midnight.
  if (ahead <= -23 * HOUR && ahead > -24 * HOUR && /^(24|0?0):00$/.test(chicagoClock(ms))) return ms + 24 * HOUR;
  // CBP posts up to an hour early ("At 9:00 am" at 8:15).
  if (ahead <= HOUR) return ms;
  // Just after midnight a leftover "11:00 pm" sits under the new day's Date line; it is last night's report.
  if (ahead >= 12 * HOUR) return ms - 24 * HOUR;
  return undefined; // further ahead: a typo
}
const chicagoClock = (ms) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).format(ms);

function rssItems(xml, now) {
  const out = {};
  for (const block of String(xml || "").match(ITEM_RE) || []) {
    const [id] = Object.keys(parseBridgeItems(block, now));
    if (id) out[id] = block;
  }
  return out;
}

// One bridge's report from one source, or null when there is none. Reports are compared by rank, newest first.
function candidate(source, block, id, now) {
  const item = block && parseBridgeItems(block, now)[id];
  if (!item) return null;
  const ms = reportMs(item.stamps, now);
  const waits = bridgeWaits(item);
  let rank = ms;
  if (ms === null) {
    // A JSON entry with no time and no vehicle status says nothing.
    if (source === "api" && waits.Vehicles === undefined) return null;
    // Closed or pending has no time: it replaces earlier hours' reports, not one from this hour.
    // The JSON is what CBP's own page shows, so a bridge it marks closed is closed now.
    rank = source === "api" && waits.Vehicles === "closed" ? Infinity : hourStart(now) - 1;
  }
  return { source, block, title: item.title, waits, ms, rank };
}

// The reports saved on the last run. report_time is used as saved: a time alone is ambiguous a day later.
// With the JSON turned off, saved JSON reports are dropped too.
function savedCandidates(previous, apiOn, now) {
  const out = {};
  try {
    const { bridges, rss } = JSON.parse(previous);
    for (const [id, block] of Object.entries(rssItems(rss, now))) {
      const { source, report_time: time, name: title, waits } = bridges[id];
      const ms = time === null ? null : Date.parse(time);
      if ((apiOn || source !== "api") && (ms === null || ms - now <= HOUR)) out[id] = { source, block, title, waits, ms, rank: ms ?? -Infinity };
    }
  } catch (_) { /* nothing usable saved yet */ }
  return out;
}

// Both feeds have an untrusted time and nothing good is saved: show the bridge as pending, never with that time.
const withoutTimes = (block) =>
  block.replace(/At\s+(?:noon|midnight|\d{1,2}(?::\d{2})?\s*[ap]m)\s*C[DS]T[^<&]*/gi, "Update Pending ");

// Per bridge, the newest of: this run's JSON, this run's RSS, the report saved last time. The JSON wins a tie.
// rssXml: the RSS text, or null when it is down. api: items from fetchApi, or null when it is turned off.
// previous: the last KV "bwt-live.json" (text), or null.
export function mergeFeeds(rssXml, api, previous, now) {
  const rss = rssItems(rssXml, now);
  const saved = savedCandidates(previous, api !== null, now);
  const bridges = {};
  let xml = rssXml || EMPTY_RSS;
  for (const [id, [number]] of Object.entries(PORTS)) {
    // In tie order. A saved JSON report beats RSS for the same hour, so one failed fetch does not swap the numbers.
    const savedApi = saved[id]?.source === "api" ? saved[id] : null;
    const choices = [candidate("api", api?.[id], id, now), savedApi, candidate("rss", rss[id], id, now), saved[id]]
      .filter((c) => c && c.ms !== undefined);
    if (!choices.length) {
      const [source, block] = rss[id] ? ["rss", rss[id]] : ["api", api?.[id]];
      if (block) choices.push(candidate(source, withoutTimes(block), id, now));
    }
    const best = choices.reduce((a, b) => (b && (!a || b.rank > a.rank) ? b : a), null);
    if (!best) continue;
    if (best.block !== rss[id]) {
      xml = rss[id] ? xml.replace(rss[id], () => best.block) : xml.replace("</channel>", () => `${best.block}</channel>`);
    }
    bridges[id] = {
      port_number: number,
      name: best.title,
      source: best.source,
      report_time: best.ms === null ? null : new Date(best.ms).toISOString(),
      waits: best.waits,
    };
  }
  return { bridges, rss: xml };
}

// True when previous (KV text) already holds these four reports. CBP's RSS carries a new pubDate on every response, so
// the files themselves always differ. The lane text covers waits, times, open lanes, hours and notices.
export function sameReports(previous, live, now) {
  const key = ({ bridges, rss }) => {
    const items = rssItems(rss, now);
    return JSON.stringify(Object.keys(PORTS).map((id) => bridges[id] && [
      bridges[id].report_time, plainText(parseBridgeItems(items[id], now)[id].description),
    ]));
  };
  try {
    return key(JSON.parse(previous)) === key(live);
  } catch (_) {
    return false;
  }
}

// CBP's JSON as { items, log }. Never throws: on any failure items is empty and the RSS is used.
// Off (items null) unless the Worker is deployed with CBP_API_FALLBACK=1.
export async function fetchApi(env, now, timeoutMs = 15000) {
  if (!env || env.CBP_API_FALLBACK !== "1") return { items: null, log: "off" };
  try {
    const r = await fetch(API_URL, {
      headers: { "User-Agent": "bwt-updater (brownsvillewaittimes.com)" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const items = apiItems(await r.text());
    const current = Object.keys(items).filter((id) => (candidate("api", items[id], id, now)?.ms ?? 0) >= hourStart(now));
    return { items, log: `fetched (${current.length} of 4 bridges have this hour)` };
  } catch (e) {
    return { items: {}, log: "failed, kept RSS: " + e.message };
  }
}
