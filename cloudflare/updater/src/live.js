// Per bridge, the newest CBP report: RSS first, CBP's JSON API when RSS lags.
// A JSON port is rewritten as an RSS <item>, so the baker and the homepage read it with the parser they already have.
import { bridgeWaits, escapeHtml, parseBridgeItems, unescapeHtml } from "../../shared/bake.js";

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

function reportMs(item, now) {
  if (!item || !item.stamps.length) return null;
  const ms = Math.max(...item.stamps);
  // Just after midnight a leftover "11:00 pm" sits under the new day's Date line; it is last night's report.
  return ms - now > 1.5 * HOUR ? ms - 24 * HOUR : ms;
}

function rssItems(xml, now) {
  const out = {};
  for (const block of String(xml || "").match(ITEM_RE) || []) {
    const [id] = Object.keys(parseBridgeItems(block, now));
    if (id) out[id] = block;
  }
  return out;
}

const newest = (block, id, now) => reportMs(parseBridgeItems(block || "", now)[id], now);

// A closed bridge keeps its last stamp, so it never counts as late. Hours that cannot be read count as open.
function isOpen(hours, now) {
  const m = /(midnight|noon|\d+)\s*(am|pm)?\s*-\s*(midnight|noon|\d+)\s*(am|pm)?/i.exec(hours || "");
  if (!m) return true;
  const hour = (n, half) => (/midnight/i.test(n) ? 0 : /noon/i.test(n) ? 12 : (n % 12) + (/pm/i.test(half || "") ? 12 : 0));
  const open = hour(m[1], m[2]), close = hour(m[3], m[4]);
  const h = +new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hourCycle: "h23", hour: "numeric" }).format(now);
  return open < close ? h >= open && h < close : h >= open || h < close;
}

export function lateBridges(items, now) {
  return Object.keys(PORTS).filter((id) => {
    const item = parseBridgeItems(items[id] || "", now)[id];
    return isOpen(item && item.hoursText, now) && (reportMs(item, now) ?? 0) < hourStart(now);
  });
}

// Replace an RSS item only when the JSON report is newer. An RSS item without a time (closed or pending) gives way
// only to a report from this hour.
export function mergeFeeds(rssXml, api, now) {
  const rss = rssItems(rssXml, now);
  const bridges = {};
  let xml = rssXml;
  for (const [id, [number]] of Object.entries(PORTS)) {
    const rssMs = newest(rss[id], id, now), apiMs = newest(api[id], id, now);
    const useApi = apiMs !== null && (rssMs === null ? apiMs >= hourStart(now) : apiMs > rssMs);
    if (useApi) {
      xml = rss[id] ? xml.replace(rss[id], () => api[id]) : xml.replace("</channel>", () => `${api[id]}</channel>`);
    } else if (!rss[id]) continue;
    const item = parseBridgeItems(useApi ? api[id] : rss[id], now)[id];
    const ms = useApi ? apiMs : rssMs;
    bridges[id] = {
      port_number: number,
      name: item.title,
      source: useApi ? "api" : "rss",
      report_time: ms === null ? null : new Date(ms).toISOString(),
      waits: bridgeWaits(item),
    };
  }
  return { bridges, rss: xml };
}

// JSON reports chosen on an earlier run, so a run that skips the JSON does not fall back to older RSS times.
function keptApiItems(previous, now) {
  try {
    const { bridges, rss } = JSON.parse(previous);
    return Object.fromEntries(Object.entries(rssItems(rss, now)).filter(([id]) => bridges[id].source === "api"));
  } catch (_) {
    return {};
  }
}

// previous is the last KV "bwt-live.json". Returns { live, log }; live is the next one.
export async function buildLive(env, rssXml, previous, now) {
  const kv = env.BWT_KV;
  let api = keptApiItems(previous, now);
  const late = lateBridges(rssItems(rssXml, now), now);
  const hour = new Date(now).toISOString().slice(0, 13);
  let log;
  if (env.CBP_API_FALLBACK !== "1") {
    api = {};
    log = "off";
  } else if (!late.length) log = "not needed";
  else if (now % HOUR < 15 * 60 * 1000) log = "waiting for :15";
  else if ((await kv.get("api-hour")) === hour) log = "already current this hour";
  else {
    try {
      const r = await fetch(API_URL, {
        headers: { "User-Agent": "bwt-updater (brownsvillewaittimes.com)" },
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const fresh = apiItems(await r.text());
      for (const id of Object.keys(fresh)) {
        if ((newest(fresh[id], id, now) ?? 0) >= (newest(api[id], id, now) ?? 0)) api[id] = fresh[id];
      }
      const current = late.filter((id) => (newest(fresh[id], id, now) ?? 0) >= hourStart(now));
      if (current.length === late.length) await kv.put("api-hour", hour);
      log = `fetched (${current.length} of ${late.length} late bridges current)`;
    } catch (e) {
      log = "failed, kept RSS: " + e.message;
    }
  }
  return { live: mergeFeeds(rssXml, api, now), log };
}
