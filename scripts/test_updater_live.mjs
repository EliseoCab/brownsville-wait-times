#!/usr/bin/env node
// Tests the bwt-updater Worker's CBP JSON fallback (cloudflare/updater/src/live.js) with a fake KV and fake fetch.
// No network, fixed clock. Each case names the regression it guards against.
import assert from "node:assert/strict";
import { refresh } from "../cloudflare/updater/src/index.js";
import { API_URL, apiItems } from "../cloudflare/updater/src/live.js";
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
  return { entries, async get(k) { return entries[k] ?? null; }, async put(k, v) { entries[k] = v; } };
}
async function run({ kv = kvStore(), feed, json, now, flag = "1" }) {
  let calls = 0;
  globalThis.fetch = async (url) => {
    if (url === API_URL) {
      calls += 1;
      if (json instanceof Error) throw json;
      return json === undefined ? new Response("down", { status: 503 }) : new Response(json);
    }
    if (url.includes("bwtRss")) return new Response(feed);
    if (url.endsWith("/xml/bwt.xml")) return new Response("<port>all</port>");
    throw new Error("unexpected fetch " + url);
  };
  await refresh({ BWT_KV: kv, CBP_API_FALLBACK: flag }, now);
  const read = (k) => (kv.entries[k] ? JSON.parse(kv.entries[k]) : null);
  return { kv, calls, live: read("bwt-live.json"), fields: read("fields"), log: read("last-run").api };
}
const sources = (live) => Object.fromEntries(Object.entries(live.bridges).map(([id, b]) => [id, b.source]));
const ALL_RSS = { bm: "rss", gateway: "rss", veterans: "rss", los_indios: "rss" };

// Regression: downloading 134 KB of JSON when RSS already has this hour.
{
  const r = await run({ feed: rss(all("2:00 pm")), json: api(all("2:00 pm")), now: at(30) });
  assert.equal(r.calls, 0);
  assert.equal(r.log, "not needed");
  assert.deepEqual(sources(r.live), ALL_RSS);
  assert.equal(r.live.bridges.bm.report_time, "2026-12-10T20:00:00.000Z");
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
  assert.deepEqual(sources(r.live), { ...ALL_RSS, bm: "api" });
  assert.equal(r.live.bridges.bm.report_time, "2026-12-10T20:00:00.000Z");
  assert.deepEqual(r.live.bridges.bm.waits, { Vehicles: 25, Ready: "closed", Pedestrian: 0 });
  assert.equal(r.live.bridges.gateway.waits.Vehicles, 10, "older JSON must not replace newer RSS");
  // The baked homepage uses the merged values, not the RSS alone.
  assert.match(r.fields.ports, /<strong>B&amp;M<\/strong>.*?Vehicles 25 min \(3 lanes open\)/);
  assert.equal(r.fields.long, "25 min");
  assert.equal(r.kv.entries["bwt.xml"].includes("25 min"), false, "bwt.xml stays CBP's RSS");
  assert.equal(r.log, "fetched (1 of 2 late bridges current)");
  assert.equal(r.kv.entries["api-hour"], undefined, "Gateway is still late, so a later run may try again");
}

// Regression: a second fetch in the hour, or losing the JSON times on a run that skips it.
{
  const kv = kvStore();
  const feed = rss(all("1:00 pm"));
  const json = api(all("2:00 pm"));
  const first = await run({ kv, feed, json, now: at(30) });
  assert.equal(first.calls, 1);
  assert.equal(kv.entries["api-hour"], "2026-12-10T20");
  const second = await run({ kv, feed, json, now: at(45) });
  assert.equal(second.calls, 0);
  assert.equal(second.log, "already current this hour");
  assert.equal(second.live.bridges.bm.source, "api");
  // Next hour, RSS still has the older report: keep the JSON times until RSS passes them.
  const third = await run({ kv, feed, json, now: at(0, 15) });
  assert.equal(third.calls, 0);
  assert.equal(third.log, "waiting for :15");
  assert.equal(third.live.bridges.bm.source, "api");
  const fourth = await run({ kv, feed: rss(all("3:00 pm")), json, now: at(5, 15) });
  assert.deepEqual(sources(fourth.live), ALL_RSS);
}

// Regression: fetching before CBP has had 15 minutes to post.
{
  assert.equal((await run({ feed: rss(all("1:00 pm")), json: api(all("2:00 pm")), now: at(14) })).calls, 0);
  assert.equal((await run({ feed: rss(all("1:00 pm")), json: api(all("2:00 pm")), now: at(15) })).calls, 1);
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
  assert.equal(r.kv.entries["api-hour"], undefined, label);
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

// Regression: closed bridges keep an old stamp, so the JSON would be fetched all night for nothing.
{
  const feed = rss({ bm: "3:00 am", gateway: "3:00 am", los_indios: "9:00 pm", veterans: "11:00 pm" }, { date: "12/11/2026" });
  assert.equal((await run({ feed, json: api(all("3:00 am")), now: at(30, 3, 11) })).calls, 0);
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

console.log("updater JSON fallback: OK");
