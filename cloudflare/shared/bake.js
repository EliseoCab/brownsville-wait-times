// JS port of scripts/bwt_rss.py + scripts/bake_static_waits.py (build_fields).
// Used by the bwt-updater Worker to precompute the baked wait-time fields.

const TZ = "America/Chicago";
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

const BRIDGES = [
  { id: "bm", short: "B&M", match: /b\s*&\s*m/i },
  { id: "gateway", short: "Gateway", match: /gateway/i },
  { id: "veterans", short: "Veterans", match: /veterans/i },
  { id: "los_indios", short: "Los Indios", match: /los\s*indios/i },
];
const BRIDGE_LABELS = {
  bm: ["B&M", "Puente Viejo"],
  gateway: ["Gateway", "Puente Nuevo"],
  veterans: ["Veterans", "Puente Los Tomates"],
  los_indios: ["Los Indios", "Puente Lucio Blanco"],
};
const LANE_SPECS = [
  ["Passenger Vehicles", /general/i, "Vehicles", "passenger-general"],
  ["Passenger Vehicles", /ready/i, "Ready", "passenger-ready"],
  ["Passenger Vehicles", /sentri/i, "SENTRI", "passenger-sentri"],
  ["Pedestrian", /general/i, "Pedestrian", null],
  ["Pedestrian", /ready/i, "Pedestrian Ready", null],
  ["Commercial Vehicles", /general/i, "Commercial", null],
  ["Commercial Vehicles", /fast/i, "FAST", null],
];
export const MARKERS = ["asof", "short", "short-hint", "long", "long-hint", "ports"];

const HOURS_LINE_RE = /Hours:\s*(.+?)(?=\s+Date:|$)/i;
const DATE_RE = /Date:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/;
const DELAY_RE = /(\d+)\s*min(?:ute)?s?\s*delay/i;
const PENDING_RE = /Update\s*Pending/i;
const LANES_OPEN_RE = /(\d+)\s*lane(?:s|\(s\))?\s*open/i;
const LANES_CLOSED_RE = /lanes?\s*closed/i;
const STAMP_RE = /At\s+(?:(noon|midnight)|(\d{1,2})(?::(\d{2}))?\s*(am|pm))\s*C[DS]T/gi;
const SECTION_SPLIT_RE = /<h4(?:\s[^>]*)?><b>\s*/i;
const SECTION_TITLE_END_RE = /<\/b>\s*<\/h4>/i;
const SECTION_PLAIN_RE =
  /(Passenger Vehicles|Pedestrian|Commercial Vehicles)\s*(.*?)(?=(?:Passenger Vehicles|Pedestrian|Commercial Vehicles|Border Notice:)|$)/gis;
const LANE_RE =
  /(General Lanes|Sentri Lanes|Ready Lanes|Fast Lanes)\s*:\s*(.*?)(?=(?:General|Sentri|Ready|Fast) Lanes\s*:|Maximum Lanes|Passenger Vehicles|Pedestrian|Commercial Vehicles|Border Notice|$)/gis;

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function unescapeHtml(s) {
  return String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}
export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}
export function plainText(text) {
  return unescapeHtml(text).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

// ---- America/Chicago helpers ----
const dtf = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
  hour: "numeric", minute: "numeric", second: "numeric",
});
const dtfName = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "short" });
function chicagoParts(ms) {
  const o = {};
  for (const p of dtf.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour, mi: +o.minute, s: +o.second };
}
function offsetMs(ms) {
  const p = chicagoParts(ms);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}
function chicagoToUtc(y, mo, d, h, mi) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let t = guess - offsetMs(guess);
  t = guess - offsetMs(t);
  return t;
}
function tzName(ms) {
  const part = dtfName.formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName");
  return part ? part.value : "CT";
}
function formatStamp(ms) {
  const p = chicagoParts(ms);
  const clock = `${p.h % 12 || 12}:${String(p.mi).padStart(2, "0")} ${p.h < 12 ? "am" : "pm"}`;
  const tz = tzName(ms);
  const full = `${MONTHS[p.mo - 1]} ${p.d}, ${p.y} · ${clock} ${tz}`;
  const off = Math.round(offsetMs(ms) / 60000);
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  const pad = (n) => String(n).padStart(2, "0");
  const iso = `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
  return { full, clock: `${clock} ${tz}`, iso };
}

// ---- parsing ----
function parseStamps(plain, day, now) {
  const out = [];
  for (const m of plain.matchAll(STAMP_RE)) {
    let hour, minute;
    if (m[1]) { hour = m[1].toLowerCase() === "noon" ? 12 : 0; minute = 0; }
    else {
      hour = parseInt(m[2], 10) % 12;
      minute = parseInt(m[3] || "0", 10);
      if (m[4].toLowerCase() === "pm") hour += 12;
    }
    if (day) out.push(chicagoToUtc(day[0], day[1], day[2], hour, minute));
    else {
      const n = chicagoParts(now);
      out.push(chicagoToUtc(n.y, n.mo, n.d, hour, minute));
    }
  }
  return out;
}
function matchBridge(title) {
  title = unescapeHtml(title).replace(/\s+/g, " ").trim();
  if (!/Brownsville/i.test(title)) return null;
  return BRIDGES.find((b) => b.match.test(title)) || null;
}
export function parseBridgeItems(xml, now) {
  const items = {};
  for (const m of String(xml || "").matchAll(/<item>(.*?)<\/item>/gis)) {
    const block = m[1];
    const t = /<title>\s*([^<]+)/i.exec(block);
    if (!t) continue;
    const title = unescapeHtml(t[1]).replace(/\s+/g, " ").trim();
    const spec = matchBridge(title);
    if (!spec) continue;
    const dm = /<description>(.*?)<\/description>/is.exec(block);
    const description = dm ? dm[1] : block;
    const plain = plainText(description);
    const hm = HOURS_LINE_RE.exec(plain);
    const dd = DATE_RE.exec(plain);
    const day = dd ? [+dd[3], +dd[1], +dd[2]] : null;
    items[spec.id] = {
      id: spec.id, title,
      hoursText: hm ? hm[1].trim() : "",
      stamps: parseStamps(plain, day, now),
      present: true, description,
    };
  }
  return items;
}
function sectionBody(description, name) {
  const markup = unescapeHtml(description);
  const re = new RegExp(name, "i");
  const parts = markup.split(new RegExp(SECTION_SPLIT_RE.source, "i"));
  if (parts.length > 1) {
    for (const part of parts.slice(1)) {
      const te = SECTION_TITLE_END_RE.exec(part);
      if (!te) continue;
      const title = plainText(part.slice(0, te.index));
      if (re.test(title)) {
        let body = part.slice(te.index + te[0].length);
        body = body.split(/Border Notice:/i)[0];
        return plainText(body);
      }
    }
  }
  const plain = plainText(markup);
  for (const m of plain.matchAll(SECTION_PLAIN_RE)) {
    if (re.test(m[1])) return m[2].replace(/\s+/g, " ").trim();
  }
  return "";
}
function lanesInSection(sectionPlain) {
  const seen = new Set();
  const out = [];
  for (const m of String(sectionPlain || "").matchAll(LANE_RE)) {
    const name = m[1].replace(/\s+/g, " ").trim();
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const raw = m[2].replace(/\s+/g, " ").trim();
    const d = DELAY_RE.exec(raw);
    const l = LANES_OPEN_RE.exec(raw);
    out.push({
      name, raw,
      delay: d ? parseInt(d[1], 10) : null,
      lanesOpen: l ? parseInt(l[1], 10) : null,
      pending: PENDING_RE.test(raw),
      closed: LANES_CLOSED_RE.test(raw),
    });
  }
  return out;
}

// ---- baking ----
function lanePhrase(label, lane) {
  if (lane.delay !== null) {
    let text = `${label} ${lane.delay} min`;
    if (lane.lanesOpen !== null) text += ` (${lane.lanesOpen} ${lane.lanesOpen === 1 ? "lane" : "lanes"} open)`;
    return text;
  }
  if (lane.closed) return `${label} closed`;
  if (lane.pending) return `${label} update pending`;
  return null;
}
// { Vehicles: 30, Ready: "closed", … } for bwt-live.json. Lanes the bridge does not have are left out.
export function bridgeWaits(item) {
  const waits = {};
  for (const [section, laneRe, label] of LANE_SPECS) {
    const lane = lanesInSection(sectionBody(item.description, section)).find((l) => laneRe.test(l.name));
    const wait = lane && (lane.delay ?? (lane.closed ? "closed" : lane.pending ? "pending" : null));
    if (wait != null) waits[label] = wait;
  }
  return waits;
}
// Passenger-vehicle lane kinds the shortest/longest cards compare, in tie-break order.
const CARD_KINDS = { "passenger-general": [0, "general lanes"], "passenger-ready": [1, "Ready lanes"], "passenger-sentri": [2, "SENTRI lanes"] };
function bridgePhrases(item) {
  const phrases = [];
  const waits = [];
  if (!item.present) return [phrases, waits];
  for (const [section, laneRe, label, role] of LANE_SPECS) {
    const body = sectionBody(item.description, section);
    const chosen = lanesInSection(body).find((l) => laneRe.test(l.name));
    if (!chosen) continue;
    const phrase = lanePhrase(label, chosen);
    if (phrase) phrases.push(phrase);
    if (CARD_KINDS[role] && chosen.delay !== null) waits.push([chosen.delay, ...CARD_KINDS[role]]);
  }
  return [phrases, waits];
}
function channelPubdate(xml) {
  const m = /<pubDate>\s*([^<]+?)\s*<\/pubDate>/i.exec(xml);
  if (!m) return null;
  const t = Date.parse(m[1].trim());
  return Number.isNaN(t) ? null : t;
}

export function buildFields(xml, nowMs = Date.now()) {
  const items = parseBridgeItems(xml, nowMs);
  const parts = [];
  const pool = []; // [minutes, kind rank, kind label, bridge order, bridge name]
  let newest = null;
  for (const spec of BRIDGES) {
    const item = items[spec.id] || { id: spec.id, present: false, stamps: [], hoursText: "", description: "" };
    const [short, mexico] = BRIDGE_LABELS[spec.id];
    const [phrases, waits] = bridgePhrases(item);
    for (const [mins, rank, label] of waits) pool.push([mins, rank, label, BRIDGES.indexOf(spec), short]);
    const inewest = item.stamps.length ? Math.max(...item.stamps) : null;
    if (inewest !== null && (newest === null || inewest > newest)) newest = inewest;
    if (inewest !== null) phrases.push(`Updated ${formatStamp(inewest).clock}`);
    else if (!phrases.length) phrases.push("No report in the latest CBP feed");
    const bits = phrases.map((p) => `<span>${escapeHtml(p)}</span>`).join("");
    const hours = item.hoursText ? `<span>${escapeHtml("Hours " + item.hoursText)}</span>` : "";
    parts.push(`<li><strong>${escapeHtml(short)}</strong><span>${escapeHtml(mexico)}</span>${hours}${bits}</li>`);
  }
  if (newest === null) newest = channelPubdate(xml);
  let full = "—", iso = "";
  if (newest !== null) ({ full, iso } = formatStamp(newest));

  let shortText, longText, shortHint, longHint;
  // The cards show the shortest and longest vehicle wait across general, Ready and SENTRI lanes.
  if (pool.length) {
    const ordered = [...pool].sort((a, b) => a[0] - b[0] || a[3] - b[3] || a[1] - b[1]);
    const lo = ordered[0], hi = ordered[ordered.length - 1];
    shortText = `${lo[0]} min`; longText = `${hi[0]} min`;
    shortHint = `${lo[4]} · ${lo[2]}`; longHint = `${hi[4]} · ${hi[2]}`;
  } else {
    shortText = longText = "—";
    shortHint = "Across open general lanes";
    longHint = "Plan extra time if needed";
  }
  const timeAttr = iso ? ` datetime="${escapeHtml(iso)}"` : "";
  const ports =
    '<section class="static-waits" id="staticWaits">' +
    `<p class="static-waits-updated"><time${timeAttr}>Updated ${escapeHtml(full)}</time></p>` +
    `<ul class="static-waits-list">${parts.join("")}</ul></section>`;
  return {
    asof: escapeHtml(full), short: escapeHtml(shortText), "short-hint": escapeHtml(shortHint),
    long: escapeHtml(longText), "long-hint": escapeHtml(longHint), ports,
  };
}

export function applyFields(page, fields) {
  for (const name of MARKERS) {
    const re = new RegExp(`<!--bwt:${name}-->[\\s\\S]*?<!--/bwt:${name}-->`);
    if (!re.test(page)) return null; // marker missing → leave page untouched
    page = page.replace(re, () => `<!--bwt:${name}-->${fields[name]}<!--/bwt:${name}-->`);
  }
  return page;
}

// ---- bridge pages (/bm/, /gateway/, /veterans/, /los-indios/) ----
// One bridge's wait times as bilingual HTML for the <!--bwt:bridge--> marker. Built by the Pages Function
// from the raw CBP XML in KV, so the Worker and the homepage fields are untouched.
export const BRIDGE_MAX_AGE_MS = 3 * 60 * 60 * 1000; // older than this: show "unavailable", never old numbers
// CBP stamps a report with the next hour (posted at 8:45 it reads "At 9:00 am"), so a stamp up to an hour ahead of
// the clock is normal. Further ahead than this is not trusted (for example a "11:30 pm" stamp placed on today just
// after midnight when the feed has no Date line).
const BRIDGE_FUTURE_SLACK_MS = 90 * 60 * 1000;
export const BRIDGE_PAGE_IDS = { "/bm/": "bm", "/gateway/": "gateway", "/veterans/": "veterans", "/los-indios/": "los_indios" };
const LANE_ES = {
  Vehicles: "Vehículos", Ready: "Ready", SENTRI: "SENTRI", Pedestrian: "Peatones",
  "Pedestrian Ready": "Peatones Ready", Commercial: "Comercial", FAST: "FAST",
};
const bi = (en, es) =>
  `<span class="lang-en">${escapeHtml(en)}</span><span class="lang-es">${escapeHtml(es)}</span>`;

function bridgeUnavailable(short) {
  return (
    '<section class="bridge-waits" id="bridgeWaits" data-state="unavailable">' +
    `<h2 class="bridge-waits-title">${bi("Wait times now", "Tiempos de espera ahora")}</h2>` +
    `<p class="bridge-waits-note">${bi(
      `Live ${short} wait times are not available right now.`,
      `Los tiempos de espera en vivo de ${short} no están disponibles ahora.`,
    )} <a href="../">${bi("Check the homepage", "Ver la página principal")}</a></p></section>`
  );
}

export function buildBridgeBlock(xml, id, nowMs = Date.now()) {
  const [short] = BRIDGE_LABELS[id];
  const item = parseBridgeItems(xml, nowMs)[id];
  if (!item || !item.present) return bridgeUnavailable(short);
  // Freshness comes from the lane report times. A bridge that is closed (all lanes "Lanes Closed") has none,
  // so fall back to the feed's own publish time, as the homepage does.
  const newest = item.stamps.length ? Math.max(...item.stamps) : channelPubdate(xml);
  if (newest === null || nowMs - newest > BRIDGE_MAX_AGE_MS || newest - nowMs > BRIDGE_FUTURE_SLACK_MS) {
    return bridgeUnavailable(short);
  }

  const rows = [];
  let hasVehicles = false;
  for (const [section, laneRe, label] of LANE_SPECS) {
    const lane = lanesInSection(sectionBody(item.description, section)).find((l) => laneRe.test(l.name));
    if (!lane) continue;
    let status;
    if (lane.delay !== null) {
      status = `<span class="lane-wait">${lane.delay} min</span>`;
      if (lane.lanesOpen !== null) {
        status += `<span class="lane-open">${lane.lanesOpen} ${bi(
          lane.lanesOpen === 1 ? "lane open" : "lanes open",
          lane.lanesOpen === 1 ? "carril abierto" : "carriles abiertos",
        )}</span>`;
      }
    } else if (lane.closed) status = `<span class="lane-wait">${bi("Closed", "Cerrado")}</span>`;
    else if (lane.pending) status = `<span class="lane-wait">${bi("Update pending", "Actualización pendiente")}</span>`;
    else continue; // N/A: the bridge does not offer this lane
    rows.push(`<li><strong>${bi(label, LANE_ES[label] || label)}</strong>${status}</li>`);
    if (label === "Vehicles") hasVehicles = true;
  }
  // The vehicle wait is what most visitors come for: without it (for example CBP renamed the section) the
  // block would look live but be incomplete, so say "unavailable" instead.
  if (!hasVehicles) return bridgeUnavailable(short);

  const { full, iso } = formatStamp(newest);
  const hours = item.hoursText
    ? `<p class="bridge-waits-hours">${bi("Hours", "Horario")}: ${escapeHtml(item.hoursText)}</p>`
    : "";
  return (
    '<section class="bridge-waits" id="bridgeWaits" data-state="live">' +
    `<h2 class="bridge-waits-title">${bi("Wait times now", "Tiempos de espera ahora")}</h2>` +
    `<p class="bridge-waits-updated"><time datetime="${escapeHtml(iso)}">${bi("Updated ", "Actualizado ")}${escapeHtml(full)}</time> · ${bi("Source: CBP", "Fuente: CBP")}</p>` +
    hours +
    `<ul class="bridge-waits-list">${rows.join("")}</ul></section>`
  );
}

export function applyBridgeBlock(page, block) {
  const re = /<!--bwt:bridge-->[\s\S]*?<!--\/bwt:bridge-->/;
  if (!re.test(page)) return null; // marker missing → leave page untouched
  return page.replace(re, () => `<!--bwt:bridge-->${block}<!--/bwt:bridge-->`);
}
