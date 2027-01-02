#!/usr/bin/env node
// Tests how the bwt-updater Worker picks the newest report per bridge from CBP's JSON and RSS
// (cloudflare/shared/live.js) with a fake KV and fake fetch.
// No network, fixed clock. Each case names the regression it guards against.
import assert from "node:assert/strict";
import { refresh } from "../cloudflare/updater/src/index.js";
import { API_URL, apiItems } from "../cloudflare/shared/live.js";
import { bridgeWaits, parseBridgeItems } from "../cloudflare/shared/bake.js";

// 2:mm pm in Brownsville (CST) on Dec 10 2026, unless a case passes another hour and day.
const at = (minute, hour = 14, day = 10) => Date.UTC(2026, 11, day, hour + 6, minute);
const DATE = "12/10/2026";
const NAMES = { bm: "B&amp;M", gateway: "Gateway", los_indios: "Los Indios", veterans: "Veterans International" };
const HOURS = { bm: "24 hrs/day", gateway: "24 hrs/day", los_indios: "6 am-10 pm", veterans: "6 am-Midnight" };
const PORT = { bm: "535501", gateway: "535504", los_indios: "535503", veterans: "535502" };

const lane = (time, minutes) => (time ? `At ${time} CST ${minutes} min delay 2 lane(s) open` : "Update Pending");
function rss(times, { date = DATE, minutes = 10 } = {}) {
  const items = Object.keys(times).map((id) =>
    `<item><title>Brownsville - ${NAMES[id]}</title><description>Hours: ${HOURS[id]} <br/> Date: ${date} <br/> ` +
    `<h4><b> Passenger Vehicles </b></h4>  Maximum Lanes: 4 <br/>General Lanes: ${lane(times[id], minutes)}  <br/>` +
    `Sentri Lanes:  N/A  <br/>Ready Lanes:  Lanes Closed  <br/></description></item>`);
  return `<rss><channel><pubDate>Thu, 10 Dec 2026 15:30:00 EST</pubDate>${items.join("")}</channel></rss>`;
}

// One port as CBP's JSON API sends it: every value is a string.
const NO_LANE = { update_time: "", operational_status: "N/A", delay_minutes: "", lanes_open: "" };
const CLOSED = { ...NO_LANE, operational_status: "Lanes Closed" };
function port(id, time, { date = DATE, minutes = "25" } = {}) {
  const open = { update_time: `At ${time} CST`, operational_status: "delay", delay_minutes: minutes, lanes_open: "3" };
  return {
    port_number: PORT[id], port_name: "Brownsville", crossing_name: "ignored", hours: HOURS[id], date, port_status: "Open",
    construction_notice: "",
    commercial_vehicle_lanes: { maximum_lanes: "N/A", standard_lanes: NO_LANE, FAST_lanes: NO_LANE },
    passenger_vehicle_lanes: { maximum_lanes: "4", standard_lanes: open, NEXUS_SENTRI_lanes: NO_LANE, ready_lanes: CLOSED },
    pedestrian_lanes: {
      maximum_lanes: "2",
      standard_lanes: { ...open, operational_status: "no delay", delay_minutes: "0", lanes_open: "1" },
      ready_lanes: NO_LANE,
    },
  };
}
const api = (times, opts) => JSON.stringify([{ port_number: "070801" }, ...Object.keys(times).map((id) => port(id, times[id], opts))]);
const all = (time) => ({ bm: time, gateway: time, los_indios: time, veterans: time });

function kvStore(entries = {}) {
  const writes = [];
  return { entries, writes, async get(k) { return entries[k] ?? null; }, async put(k, v) { writes.push(k); entries[k] = v; } };
}
async function run({ kv = kvStore(), feed, json, now, flag = "1" }) {
  let calls = 0;
  const before = kv.writes.length;
  globalThis.fetch = async (url) => {
    if (url === API_URL) {
      calls += 1;
      if (json instanceof Error) throw json;
      return json === undefined ? new Response("down", { status: 503 }) : new Response(json);
    }
    if (url.includes("bwtRss")) return feed === undefined ? new Response("down", { status: 503 }) : new Response(feed);
    if (url.endsWith("/xml/bwt.xml")) return new Response("<port>all</port>");
    throw new Error("unexpected fetch " + url);
  };
  await refresh({ BWT_KV: kv, CBP_API_FALLBACK: flag }, now);
  const read = (k) => (kv.entries[k] ? JSON.parse(kv.entries[k]) : null);
  const liveWrites = kv.writes.slice(before).filter((k) => k === "bwt-live.json" || k === "fields");
  return { kv, calls, liveWrites, live: read("bwt-live.json"), fields: read("fields"), log: read("last-run").api };
}
const sources = (live) => Object.fromEntries(Object.entries(live.bridges).map(([id, b]) => [id, b.source]));
const ALL_RSS = { bm: "rss", gateway: "rss", veterans: "rss", los_indios: "rss" };
const ALL_API = { bm: "api", gateway: "api", veterans: "api", los_indios: "api" };
const times = (live) => Object.fromEntries(Object.entries(live.bridges).map(([id, b]) => [id, b.report_time]));

// Regression: the JSON is skipped, or loses to RSS, when both have the same hour. CBP's own page shows the JSON.
{
  const r = await run({ feed: rss(all("2:00 pm")), json: api(all("2:00 pm")), now: at(30) });
  assert.equal(r.calls, 1);
  assert.equal(r.log, "fetched (4 of 4 bridges have this hour)");
  assert.deepEqual(sources(r.live), ALL_API);
  assert.equal(r.live.bridges.bm.report_time, "2026-12-10T20:00:00.000Z");
  assert.deepEqual(r.live.bridges.bm.waits, { Vehicles: 25, Ready: "closed", Pedestrian: 0 });
}

// Regression: RSS that is newer than the JSON is ignored.
{
  const r = await run({ feed: rss(all("2:00 pm")), json: api(all("1:00 pm")), now: at(30) });
  assert.deepEqual(sources(r.live), ALL_RSS);
  assert.deepEqual(r.live.bridges.bm.waits, { Vehicles: 10, Ready: "closed" });
}

// Regression: a late bridge stays on old numbers, or older JSON replaces newer RSS.
{
  const r = await run({
    feed: rss({ ...all("2:00 pm"), bm: "1:00 pm", gateway: "1:00 pm" }),
    json: api({ ...all("2:00 pm"), gateway: "12:00 pm" }),
    now: at(30),
  });
  assert.equal(r.calls, 1);
  assert.deepEqual(sources(r.live), { ...ALL_API, gateway: "rss" });
  assert.equal(r.live.bridges.bm.report_time, "2026-12-10T20:00:00.000Z");
  assert.deepEqual(r.live.bridges.bm.waits, { Vehicles: 25, Ready: "closed", Pedestrian: 0 });
  assert.equal(r.live.bridges.gateway.waits.Vehicles, 10, "older JSON must not replace newer RSS");
  // The baked homepage uses the merged values, not the RSS alone.
  assert.match(r.fields.ports, /<strong>B&amp;M<\/strong>.*?Vehicles 25 min \(3 lanes open\)/);
  assert.equal(r.fields.long, "25 min");
  assert.equal(r.kv.entries["bwt.xml"].includes("25 min"), false, "bwt.xml stays CBP's RSS");
  assert.equal(r.log, "fetched (3 of 4 bridges have this hour)");
}

// Regression: the old limits (not before :15, once an hour) come back and the site trails CBP by up to 30 minutes.
{
  const kv = kvStore({ "api-hour": "2026-12-10T20" });
  for (const minute of [0, 5, 10, 14, 15, 20, 30, 45]) {
    const r = await run({ kv, feed: rss(all("1:00 pm")), json: api(all("2:00 pm")), now: at(minute) });
    assert.equal(r.calls, 1, `:${minute}`);
    assert.deepEqual(sources(r.live), ALL_API, `:${minute}`);
  }
}

// Regression: one failed JSON fetch puts a bridge back on older RSS times.
{
  const kv = kvStore();
  const feed = rss(all("1:00 pm"));
  await run({ kv, feed, json: api(all("2:00 pm")), now: at(30) });
  const down = await run({ kv, feed, now: at(45) });
  assert.match(down.log, /^failed, kept RSS: HTTP 503/);
  assert.deepEqual(sources(down.live), ALL_API);
  assert.deepEqual(down.liveWrites, []);
  const sameHour = await run({ kv, feed: rss(all("2:00 pm")), now: at(50) });
  assert.deepEqual(sources(sameHour.live), ALL_API, "RSS for the same hour does not swap the numbers");
  const newer = await run({ kv, feed: rss(all("3:00 pm")), now: at(5, 15) });
  assert.deepEqual(sources(newer.live), ALL_RSS);
}

// Regression: a port missing from the JSON leaves that bridge without a report or stops the others.
{
  const { gateway: _gone, ...rest } = all("2:00 pm");
  const r = await run({ feed: rss(all("2:00 pm")), json: api(rest), now: at(30) });
  assert.deepEqual(sources(r.live), { ...ALL_API, gateway: "rss" });
  assert.equal(r.live.bridges.gateway.waits.Vehicles, 10);
}

// Regression: RSS being down keeps a current JSON report off the site. Retry pauses are skipped, not slept.
{
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { queueMicrotask(fn); return 0; };
  try {
    const r = await run({ kv: kvStore({ "bwt.xml": rss(all("1:00 pm")) }), json: api(all("2:00 pm")), now: at(30) });
    assert.deepEqual(sources(r.live), ALL_API);
    assert.match(r.fields.ports, /Vehicles 25 min/);
  } finally {
    globalThis.setTimeout = realTimeout;
  }
}

// Regression: a report posted early ("At 3:00 pm" at 2:15) is held back until the hour starts.
for (const source of ["api", "rss"]) {
  const kv = kvStore();
  await run({ kv, feed: rss(all("2:00 pm")), json: api(all("2:00 pm")), now: at(5) });
  const r = await run({
    kv, now: at(15),
    feed: rss(all(source === "rss" ? "3:00 pm" : "2:00 pm")), json: api(all(source === "api" ? "3:00 pm" : "2:00 pm")),
  });
  assert.equal(r.live.bridges.bm.report_time, "2026-12-10T21:00:00.000Z", source);
  assert.equal(r.live.bridges.bm.source, source);
}
// Regression: at 11:15 pm an early "12:00 am" under today's Date line reads as 23 hours old.
{
  const r = await run({ feed: rss(all("11:00 pm")), json: api(all("12:00 am")), now: at(15, 23) });
  assert.equal(r.live.bridges.bm.report_time, "2026-12-11T06:00:00.000Z");
  assert.deepEqual(sources(r.live), ALL_API);
}

// Regression: a mistyped hour replaces a good report. At 2:15 pm "4:00 pm" is 2 hours ahead; "2:00 am" typed as
// "pm" at 1 am is 13 hours ahead.
{
  const kv = kvStore();
  const good = await run({ kv, feed: rss(all("2:00 pm")), json: api(all("2:00 pm")), now: at(5) });
  for (const [label, feed, json] of [
    ["both feeds", rss(all("4:00 pm"), { minutes: 99 }), api(all("4:00 pm"), { minutes: "99" })],
    ["JSON only, RSS older", rss(all("1:00 pm")), api(all("4:00 pm"), { minutes: "99" })],
    ["RSS only, JSON down", rss(all("6:00 pm"), { minutes: 99 }), undefined],
  ]) {
    const r = await run({ kv, feed, json, now: at(15) });
    assert.deepEqual(r.live, good.live, label + ": keeps the last good reports");
    assert.deepEqual(r.liveWrites, [], label);
  }
  // Only the bridge with the typo is held back.
  const one = await run({ kv, feed: rss(all("2:00 pm")), json: api({ ...all("3:00 pm"), bm: "5:00 pm" }), now: at(20) });
  assert.deepEqual(times(one.live), {
    bm: "2026-12-10T20:00:00.000Z", gateway: "2026-12-10T21:00:00.000Z",
    veterans: "2026-12-10T21:00:00.000Z", los_indios: "2026-12-10T21:00:00.000Z",
  });
  const night = kvStore();
  await run({ kv: night, feed: rss(all("1:00 am")), json: api(all("1:00 am")), now: at(0, 1) });
  const ampm = await run({ kv: night, feed: rss(all("1:00 am")), json: api(all("2:00 pm"), { minutes: "99" }), now: at(5, 1) });
  assert.equal(ampm.live.bridges.bm.waits.Vehicles, 25, "am/pm typo");
}
// Regression: only saved JSON reports survive a typo; a saved RSS report is lost, with the JSON down or turned off.
for (const flag of ["1", null]) {
  const kv = kvStore();
  const good = await run({ kv, feed: rss(all("2:00 pm")), now: at(5), flag });
  const r = await run({ kv, feed: rss(all("4:00 pm"), { minutes: 99 }), now: at(15), flag });
  assert.deepEqual(r.live, good.live);
  assert.deepEqual(sources(r.live), ALL_RSS);
}
// Regression: the last good report is re-read as tonight's once its clock time comes round again the next day.
{
  const kv = kvStore();
  const date = "12/11/2026";
  const night = await run({ kv, feed: rss(all("11:00 pm"), { date }), json: api(all("11:00 pm"), { date }), now: at(5, 0, 11) });
  assert.equal(night.live.bridges.bm.report_time, "2026-12-11T05:00:00.000Z", "last night's 11 pm, not a typo");
  assert.equal(night.live.bridges.bm.waits.Vehicles, 25);
  const r = await run({ kv, feed: rss(all("10:00 pm"), { date }), json: api(all("10:00 pm"), { date }), now: at(5, 22, 11) });
  assert.equal(r.live.bridges.bm.report_time, "2026-12-12T04:00:00.000Z");
}
// Regression: with nothing good saved, a mistyped hour is shown as the report time, or the bridge disappears.
{
  const r = await run({ feed: rss(all("5:00 pm"), { minutes: 99 }), json: api(all("5:00 pm"), { minutes: "99" }), now: at(15) });
  assert.equal(r.live.bridges.bm.report_time, null);
  assert.equal(r.live.bridges.bm.waits.Vehicles, "pending");
  assert.equal(Object.keys(r.live.bridges).length, 4);
  assert.doesNotMatch(r.live.rss, /5:00 pm|99 min/);
  const next = await run({ kv: r.kv, feed: rss(all("2:00 pm")), json: api(all("2:00 pm")), now: at(20) });
  assert.equal(next.live.bridges.bm.waits.Vehicles, 25, "the corrected report replaces it");
}

// Regression: 168 runs a day rewrite the same reports. CBP's RSS has a new pubDate every time; that is not a change.
{
  const kv = kvStore();
  const json = api(all("2:00 pm"));
  const feed = (pubDate) => rss(all("1:00 pm")).replace(/<pubDate>.*?<\/pubDate>/, `<pubDate>${pubDate}</pubDate>`);
  const first = await run({ kv, feed: feed("Thu, 10 Dec 2026 15:05:00 EST"), json, now: at(5) });
  assert.deepEqual(first.liveWrites, ["fields", "bwt-live.json"]);
  const same = await run({ kv, feed: feed("Thu, 10 Dec 2026 15:10:00 EST"), json, now: at(10) });
  assert.deepEqual(same.liveWrites, []);
  const wait = await run({ kv, feed: feed("Thu, 10 Dec 2026 15:15:00 EST"), json: api(all("2:00 pm"), { minutes: "40" }), now: at(15) });
  assert.deepEqual(wait.liveWrites, ["fields", "bwt-live.json"], "one write each for a corrected wait");
  assert.match(wait.fields.ports, /Vehicles 40 min/);
  const stamp = await run({ kv, feed: feed("Thu, 10 Dec 2026 15:20:00 EST"), json: api(all("3:00 pm"), { minutes: "40" }), now: at(20) });
  assert.deepEqual(stamp.liveWrites, ["fields", "bwt-live.json"], "one write each for a new hour");
  // Same hour and waits, but the page also shows how many lanes are open.
  const lanes = JSON.parse(api(all("3:00 pm"), { minutes: "40" }));
  lanes[1].passenger_vehicle_lanes.standard_lanes.lanes_open = "4";
  const opened = await run({ kv, feed: feed("Thu, 10 Dec 2026 15:30:00 EST"), json: JSON.stringify(lanes), now: at(30) });
  assert.match(opened.fields.ports, /4 lanes open/);
}
// Regression: a damaged saved file stops every later write.
{
  const r = await run({ kv: kvStore({ "bwt-live.json": "{broken" }), feed: rss(all("2:00 pm")), json: api(all("2:00 pm")), now: at(30) });
  assert.deepEqual(r.liveWrites, ["fields", "bwt-live.json"]);
  assert.deepEqual(sources(r.live), ALL_API);
}

// Regression: a JSON outage or a changed format blanks the site or stops the RSS and all-ports updates.
for (const [label, json] of [
  ["HTTP error", undefined],
  ["network error", new Error("reset")],
  ["HTML page", "<html></html>"],
  ["not a list", "{}"],
  ["null", "null"],
  ["no Brownsville ports", '[null,{"port_number":"070801"}]'],
]) {
  const r = await run({ feed: rss(all("1:00 pm")), json, now: at(30) });
  assert.equal(r.calls, 1, label + ": one try, no retries");
  assert.match(r.log, /^failed, kept RSS/, label);
  assert.deepEqual(sources(r.live), ALL_RSS, label);
  assert.match(r.fields.ports, /Vehicles 10 min/, label);
  assert.ok(r.kv.entries["bwt-all.xml"], label);
}

// Regression: an error while merging freezes the baked homepage numbers.
{
  const kv = kvStore();
  const get = kv.get;
  kv.get = async (k) => { if (k === "bwt-live.json") throw new Error("KV down"); return get(k); };
  const r = await run({ kv, feed: rss(all("2:00 pm")), now: at(30) });
  assert.equal(r.log, "error KV down");
  assert.match(r.fields.ports, /Vehicles 10 min/);
}

// Regression: one failed write leaves the baked homepage numbers on older data until the feed changes again.
for (const broken of ["fields", "bwt-live.json"]) {
  const kv = kvStore();
  const put = kv.put;
  const feed = rss(all("1:00 pm")), json = api(all("2:00 pm"));
  let failed = false;
  kv.put = async (k, v) => { if (k === broken && !failed) { failed = true; throw new Error("KV down"); } return put(k, v); };
  const first = await run({ kv, feed, json, now: at(30) });
  assert.equal(first.log, "error KV down", broken);
  if (broken === "bwt-live.json") assert.match(first.fields.ports, /Vehicles 25 min/, "newer numbers already saved stay");
  const second = await run({ kv, feed, json: api(all("2:00 pm")), now: at(0, 15) });
  assert.ok(second.live, broken + ": written on the next run");
  assert.match(second.fields.ports, new RegExp(`Vehicles ${second.live.bridges.bm.waits.Vehicles} min`), broken + ": page and file agree");
}

// Regression: a later JSON answer with missing lanes or an older time replaces a newer JSON report already saved.
for (const [label, change] of [
  ["no lane groups", (p) => { delete p.passenger_vehicle_lanes; delete p.pedestrian_lanes; delete p.commercial_vehicle_lanes; }],
  ["no vehicle lanes, newer walkers", (p) => { delete p.passenger_vehicle_lanes; }],
  ["no times", (p) => { p.passenger_vehicle_lanes.standard_lanes = NO_LANE; p.pedestrian_lanes.standard_lanes = NO_LANE; }],
  ["older time", (p) => { for (const g of ["passenger_vehicle_lanes", "pedestrian_lanes"]) p[g].standard_lanes.update_time = "At 1:00 pm CST"; }],
]) {
  const kv = kvStore();
  const feed = rss({ ...all("1:00 pm"), bm: "12:00 pm" });
  await run({ kv, feed, json: api(all("2:00 pm")), now: at(30) });
  const p = port("bm", "3:00 pm", { minutes: "99" });
  change(p);
  const r = await run({ kv, feed, json: JSON.stringify([p, port("gateway", "3:00 pm")]), now: at(30, 15) });
  assert.equal(r.calls, 1, label);
  assert.equal(r.live.bridges.bm.report_time, "2026-12-10T20:00:00.000Z", label + ": keeps the 2:00 pm report");
  assert.equal(r.live.bridges.bm.waits.Vehicles, 25, label);
  assert.equal(r.live.bridges.gateway.report_time, "2026-12-10T21:00:00.000Z", label + ": other bridges still move on");
}

// Regression: the fallback turns on by itself when the Worker is deployed without the variable.
{
  const kv = kvStore();
  await run({ kv, feed: rss(all("1:00 pm")), json: api(all("2:00 pm")), now: at(30), flag: "1" });
  const r = await run({ kv, feed: rss(all("1:00 pm")), json: api(all("2:00 pm")), now: at(31), flag: null });
  assert.equal(r.calls, 0);
  assert.equal(r.log, "off");
  assert.deepEqual(sources(r.live), ALL_RSS, "turning it off drops the JSON times");
}

// Regression: a bridge the JSON marks closed keeps showing its last wait while RSS lags.
{
  const kv = kvStore();
  const feed = rss(all("2:00 pm"));
  await run({ kv, feed, json: api(all("2:00 pm")), now: at(5) });
  const closed = port("los_indios", "2:00 pm");
  closed.passenger_vehicle_lanes.standard_lanes = CLOSED;
  closed.pedestrian_lanes.standard_lanes = CLOSED;
  const r = await run({ kv, feed, json: JSON.stringify([closed]), now: at(20) });
  assert.deepEqual(r.live.bridges.los_indios.waits, { Vehicles: "closed", Ready: "closed", Pedestrian: "closed" });
  assert.equal(r.live.bridges.bm.waits.Vehicles, 25, "other bridges keep their report");
}

// Regression: just after midnight a leftover "11:00 pm" under the new date reads as newer than "12:00 am".
{
  const date = "12/11/2026";
  const r = await run({ feed: rss(all("11:00 pm"), { date }), json: api(all("12:00 am"), { date }), now: at(30, 0, 11) });
  assert.equal(r.calls, 1);
  assert.equal(r.live.bridges.bm.source, "api");
  assert.equal(r.live.bridges.bm.report_time, "2026-12-11T06:00:00.000Z");
}

// Regression: "Update Pending" or a bridge missing from RSS hides a current JSON report, or an old one replaces it.
{
  const { bm: _gone, ...rest } = all("2:00 pm");
  const feed = rss({ ...rest, gateway: "" });
  const good = await run({ feed, json: api(all("2:00 pm")), now: at(30) });
  assert.equal(good.live.bridges.gateway.source, "api");
  assert.equal(good.live.bridges.bm.source, "api");
  const old = await run({ feed, json: api(all("1:00 pm")), now: at(30) });
  assert.equal(old.live.bridges.gateway.source, "rss");
  assert.deepEqual(old.live.bridges.gateway.waits, { Vehicles: "pending", Ready: "closed" });
}

// Regression: JSON lanes land on the wrong lane, or the rewritten item stops matching CBP's RSS title and layout.
{
  const p = port("veterans", "2:00 pm");
  const open = (minutes) => ({ update_time: "At 2:00 pm CST", operational_status: "delay", delay_minutes: minutes, lanes_open: "1" });
  p.commercial_vehicle_lanes = { maximum_lanes: "4", standard_lanes: open("1"), FAST_lanes: open("2") };
  p.passenger_vehicle_lanes = { maximum_lanes: "8", standard_lanes: open("3"), NEXUS_SENTRI_lanes: open("4"), ready_lanes: open("5") };
  p.pedestrian_lanes = { maximum_lanes: "2", standard_lanes: open("6"), ready_lanes: { ...NO_LANE, operational_status: "Update Pending" } };
  p.construction_notice = "<![CDATA[Bring <b>ID</b> & papers]]>";
  const item = parseBridgeItems(apiItems(JSON.stringify([p])).veterans, at(30)).veterans;
  assert.equal(item.title, "Brownsville - Veterans International");
  assert.equal(item.hoursText, "6 am-Midnight");
  assert.deepEqual(bridgeWaits(item), {
    Vehicles: 3, Ready: 5, SENTRI: 4, Pedestrian: 6, "Pedestrian Ready": "pending", Commercial: 1, FAST: 2,
  });
  assert.match(item.description, /Border Notice: <\/b>Bring ID &amp; papers$/);
}

console.log("updater JSON and RSS: OK");
