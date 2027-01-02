#!/usr/bin/env node
// Tests /bwt.xml from the backup Worker (worker/src/index.js): CBP's JSON first, RSS when it fails, and the same
// answer as the bwt-updater Worker. Fake fetch, cache and KV, fixed clock, no network.
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";
import { refresh } from "../cloudflare/updater/src/index.js";
import { API_URL } from "../cloudflare/shared/live.js";
import { bridgeWaits, parseBridgeItems } from "../cloudflare/shared/bake.js";

const at = (minute, hour = 14) => Date.UTC(2026, 11, 10, hour + 6, minute); // Dec 10 2026, Brownsville (CST)
const PORTS = { bm: ["535501", "B&amp;M"], gateway: ["535504", "Gateway"], veterans: ["535502", "Veterans International"], los_indios: ["535503", "Los Indios"] };
const IDS = Object.keys(PORTS);
const all = (time) => Object.fromEntries(IDS.map((id) => [id, time]));

const rss = (times, minutes = 10) => `<rss><channel><pubDate>x</pubDate>${IDS.map((id) =>
  `<item><title>Brownsville - ${PORTS[id][1]}</title><description>Hours: 24 hrs/day <br/> Date: 12/10/2026 <br/> ` +
  `<h4><b> Passenger Vehicles </b></h4>  Maximum Lanes: 4 <br/>General Lanes: At ${times[id]} CST ${minutes} min delay 2 lane(s) open  <br/>` +
  `</description></item>`).join("")}</channel></rss>`;
const NO_LANE = { update_time: "", operational_status: "N/A", delay_minutes: "", lanes_open: "" };
const json = (times, minutes = "25") => JSON.stringify(Object.keys(times).map((id) => ({
  port_number: PORTS[id][0], hours: "24 hrs/day", date: "12/10/2026", construction_notice: "",
  passenger_vehicle_lanes: {
    maximum_lanes: "4", NEXUS_SENTRI_lanes: NO_LANE, ready_lanes: NO_LANE,
    standard_lanes: { update_time: `At ${times[id]} CST`, operational_status: "delay", delay_minutes: minutes, lanes_open: "3" },
  },
})));

// Runs fn with the clock, network and edge cache replaced, and puts them back after.
async function withFakes({ now, feed, api, cache = new Map() }, fn) {
  const real = { Date: globalThis.Date, fetch: globalThis.fetch, caches: globalThis.caches, timeout: AbortSignal.timeout };
  const asked = { api: 0, rss: 0, apiTimeouts: [] };
  globalThis.Date = class extends real.Date {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  };
  globalThis.caches = { default: {
    async match(r) { const hit = cache.get(r.url); return hit && new Response(hit.body, { headers: hit.headers }); },
    async put(r, res) { cache.set(r.url, { body: await res.text(), headers: [...res.headers] }); },
  } };
  AbortSignal.timeout = (ms) => { asked.apiTimeouts.push(ms); return new AbortController().signal; };
  const reply = (body) => {
    if (body instanceof Error) throw body;
    return body === undefined ? new Response("down", { status: 503 }) : new Response(body);
  };
  globalThis.fetch = async (url) => {
    if (url === API_URL) { asked.api += 1; return reply(api); }
    if (url.includes("bwtRss")) { asked.rss += 1; return reply(feed); }
    if (url.endsWith("/xml/bwt.xml")) return new Response("<port>all</port>");
    throw new Error("unexpected fetch " + url);
  };
  try {
    return { asked, ...(await fn()) };
  } finally {
    globalThis.Date = real.Date;
    globalThis.fetch = real.fetch;
    globalThis.caches = real.caches;
    AbortSignal.timeout = real.timeout;
  }
}
async function pending(fn) {
  const jobs = [];
  const out = await fn({ waitUntil: (p) => jobs.push(p) });
  await Promise.all(jobs);
  return out;
}
const kvStore = (entries = {}) => {
  const writes = [];
  return { entries, writes, async get(k) { return entries[k] ?? null; }, async put(k, v) { writes.push(k); entries[k] = v; } };
};
// path and env default to a visitor's request with the JSON turned on.
const backup = ({ path = "/bwt.xml", kv = kvStore(), flag = "1", ...fakes }) => withFakes(fakes, async () => {
  const res = await pending((ctx) => worker.fetch(new Request("https://worker.test" + path), { BWT_KV: kv, CBP_API_FALLBACK: flag }, ctx));
  return { status: res.status, source: res.headers.get("X-BWT-Source"), text: await res.text(), kv };
});
const updater = ({ kv, ...fakes }) => withFakes(fakes, async () => {
  await refresh({ BWT_KV: kv, CBP_API_FALLBACK: "1" }, fakes.now);
  return { live: JSON.parse(kv.entries["bwt-live.json"]) };
});
const vehicles = (text, now) => {
  const items = parseBridgeItems(text, now);
  return Object.fromEntries(IDS.map((id) => [id, items[id] && bridgeWaits(items[id]).Vehicles]));
};

// Regression: the homepage shows different waits depending on which Worker answers first.
{
  const now = at(15);
  const saved = JSON.stringify((await updater({ kv: kvStore(), now: at(5), feed: rss(all("2:00 pm")), api: json(all("2:00 pm"), "33") })).live);
  const { bm: _gone, ...noBm } = all("2:00 pm");
  for (const [label, feed, api] of [
    ["JSON newer", rss(all("1:00 pm")), json(all("2:00 pm"))],
    ["RSS newer", rss(all("2:00 pm")), json(all("1:00 pm"))],
    ["same hour", rss(all("2:00 pm")), json(all("2:00 pm"))],
    ["mixed", rss({ ...all("1:00 pm"), bm: "2:00 pm" }), json({ ...all("2:00 pm"), bm: "1:00 pm" })],
    ["port missing", rss(all("2:00 pm")), json(noBm)],
    ["JSON down", rss(all("2:00 pm")), undefined],
    ["JSON is HTML", rss(all("2:00 pm")), "<html></html>"],
    ["JSON timed out", rss(all("2:00 pm")), new Error("timeout")],
    ["1 hour early", rss(all("2:00 pm")), json(all("3:00 pm"))],
    ["2 hours ahead", rss(all("4:00 pm"), 99), json(all("4:00 pm"), "99")],
  ]) {
    for (const entries of [{}, { "bwt-live.json": saved }]) {
      const where = label + (entries["bwt-live.json"] ? ", with saved reports" : "");
      const b = await backup({ now, feed, api, kv: kvStore({ ...entries }) });
      const u = await updater({ now, feed, api, kv: kvStore({ ...entries }) });
      assert.equal(b.status, 200, where);
      assert.equal(b.asked.api, 1, where);
      const mine = parseBridgeItems(b.text, now), theirs = parseBridgeItems(u.live.rss, now);
      assert.equal(Object.keys(mine).length, 4, where);
      assert.deepEqual(mine, theirs, where);
      assert.deepEqual(b.kv.writes, [], where + ": the backup Worker only reads the updater's KV");
    }
  }
}

// Regression: the backup ignores the JSON, or a JSON failure takes it down.
{
  const now = at(15);
  assert.deepEqual(vehicles((await backup({ now, feed: rss(all("1:00 pm")), api: json(all("2:00 pm")) })).text, now), all(25));
  assert.deepEqual(vehicles((await backup({ now, feed: rss(all("2:00 pm")), api: json(all("1:00 pm")) })).text, now), all(10));
  assert.deepEqual(vehicles((await backup({ now, feed: rss(all("1:00 pm")) })).text, now), all(10));
  assert.deepEqual(vehicles((await backup({ now, api: json(all("2:00 pm")) })).text, now), all(25), "RSS down, JSON up");
}

// Regression: a mistyped hour replaces the last good report on the backup.
{
  const good = await updater({ kv: kvStore(), now: at(5), feed: rss(all("2:00 pm")), api: json(all("2:00 pm"), "33") });
  const kv = kvStore({ "bwt-live.json": JSON.stringify(good.live) });
  const r = await backup({ kv, now: at(15), feed: rss(all("4:00 pm"), 99), api: json(all("4:00 pm"), "99") });
  assert.deepEqual(vehicles(r.text, at(15)), all(33));
}

// Regression: the backup stops working when KV is missing or down.
for (const kv of [null, { async get() { throw new Error("KV down"); } }]) {
  const r = await backup({ kv, now: at(15), feed: rss(all("1:00 pm")), api: json(all("2:00 pm")) });
  assert.equal(r.status, 200);
  assert.deepEqual(vehicles(r.text, at(15)), all(25));
}

// Regression: with both CBP feeds down, visitors get an error instead of the last good copy.
{
  const cache = new Map();
  await backup({ cache, now: at(5), feed: rss(all("2:00 pm")), api: json(all("2:00 pm")) });
  for (const path of ["/bwt.xml", "/?fresh=1"]) {
    const r = await backup({ cache, path, now: at(15) });
    assert.equal(r.status, 200, path);
    assert.equal(r.source, "stale", path);
    assert.deepEqual(vehicles(r.text, at(15)), all(25), path);
  }
  assert.equal((await backup({ now: at(15) })).status, 502, "nothing saved and both feeds down");
}

// Regression: a slow JSON holds a visitor past the homepage's 8-second limit. The cron can wait longer.
{
  const feeds = { now: at(15), feed: rss(all("2:00 pm")), api: json(all("2:00 pm")) };
  assert.deepEqual((await backup(feeds)).asked.apiTimeouts, [5000]);
  assert.deepEqual((await backup({ ...feeds, path: "/?fresh=1" })).asked.apiTimeouts, [5000]);
  const cache = new Map();
  const cron = await withFakes({ ...feeds, cache }, async () => {
    await pending((ctx) => worker.scheduled({ cron: "15 * * * *", scheduledTime: at(15) }, { CBP_API_FALLBACK: "1" }, ctx));
    return {};
  });
  assert.deepEqual(cron.asked.apiTimeouts, [15000]);
  const cached = await backup({ ...feeds, cache });
  assert.equal(cached.source, "cache", "the cron's copy is served");
  assert.equal(cached.asked.api, 0);
  assert.deepEqual(vehicles(cached.text, at(15)), all(25));
}

// Regression: the JSON turns on by itself when the Worker is deployed without the variable.
{
  const r = await backup({ flag: null, now: at(15), feed: rss(all("1:00 pm")), api: json(all("2:00 pm")) });
  assert.equal(r.asked.api, 0);
  assert.equal(r.text, rss(all("1:00 pm")), "CBP's RSS, unchanged");
}

console.log("backup Worker feed: OK");
