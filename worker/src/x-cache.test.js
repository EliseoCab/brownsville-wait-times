import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import worker from "./index.js";

const START = Date.UTC(2026, 11, 30, 23, 0, 0);
const MINUTE = 60 * 1000;

const SQLITE = [
  "import sys, json, sqlite3",
  "db = sqlite3.connect(':memory:')",
  "db.row_factory = sqlite3.Row",
  "db.execute('CREATE TABLE checkins (created_at INTEGER)')",
  "for line in sys.stdin:",
  " try:",
  "  sql, args = json.loads(line)",
  "  cur = db.execute(sql, args)",
  "  row = cur.fetchone()",
  "  db.commit()",
  "  print(json.dumps({'row': dict(row) if row else None}), flush=True)",
  " except Exception as e:",
  "  print(json.dumps({'error': str(e)}), flush=True)",
].join("\n") + "\n";

function database() {
  const child = spawn("python3", ["-u", "-c", SQLITE]);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let queue = Promise.resolve();
  const db = {
    broken: false,
    prepare(sql) {
      let args = [];
      const run = () => {
        const result = queue.then(async () => {
          if (db.broken && sql.includes("x_posts_cache")) throw new Error("D1 unavailable");
          child.stdin.write(JSON.stringify([sql, args]) + "\n");
          const { value } = await lines.next();
          const out = JSON.parse(value);
          if (out.error) throw new Error(out.error);
          return out.row;
        });
        queue = result.catch(() => {});
        return result;
      };
      const stmt = {
        bind(...values) { args = values; return stmt; },
        first: run,
        run,
      };
      return stmt;
    },
    close() { child.stdin.end(); },
  };
  return db;
}

async function fixture(t, useDb = true) {
  const old = { fetch: globalThis.fetch, caches: globalThis.caches, now: Date };
  const state = { github: [], now: START, x: 0, cbp: 0, xFail: false, legacy: null };
  function makeCache() {
    const entries = new Map();
    const key = (r) => typeof r === "string" ? r : r.url;
    return {
      entries,
      async match(r) {
        const hit = entries.get(key(r));
        if (!hit) return undefined;
        if (hit.expires <= state.now) { entries.delete(key(r)); return undefined; }
        return new Response(hit.body, { status: hit.status, headers: hit.headers });
      },
      async put(r, res) {
        const age = /max-age=(\d+)/.exec(res.headers.get("Cache-Control") || "");
        entries.set(key(r), {
          body: await res.text(), status: res.status,
          headers: [...res.headers], expires: state.now + (age ? Number(age[1]) * 1000 : 0),
        });
      },
    };
  }
  const cachesByRegion = { cron: makeCache(), visitor: makeCache() };
  let region = "cron";
  globalThis.caches = { get default() { return cachesByRegion[region]; } };
  class FixedDate extends old.now {
    constructor(...args) { if (args.length) super(...args); else super(state.now); }
    static now() { return state.now; }
  }
  globalThis.Date = FixedDate;
  globalThis.fetch = async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://api.twitter.com/")) {
      state.x++;
      if (state.xFail) return new Response("unavailable", { status: 503 });
      if (url.includes("/users/by/username/")) {
        return Response.json({ data: { id: "1", name: "DFO Laredo", username: "DFOLaredo" } });
      }
      return Response.json({ data: [{ id: String(state.x), text: "Fixture post" }] });
    }
    if (url.startsWith("https://bwt.cbp.gov/")) {
      state.cbp++;
      return new Response("<rss><channel><item><title>Fixture</title></item></channel></rss>");
    }
    if (url.startsWith("https://api.github.com/")) {
      state.github.push(url);
      return new Response(null, { status: 204 });
    }
    throw new Error("Unexpected network call: " + url);
  };
  const db = useDb ? database() : null;
  const env = { X_BEARER_TOKEN: "fixture-token", ...(db ? { DB: db } : {}) };
  t.after(() => {
    globalThis.fetch = old.fetch;
    globalThis.caches = old.caches;
    globalThis.Date = old.now;
    if (db) db.close();
  });

  async function invoke(fn) {
    const pending = [];
    const ctx = { waitUntil(p) { pending.push(p); } };
    const result = await fn(ctx);
    await Promise.all(pending);
    return result;
  }
  return {
    state, env, db, cachesByRegion,
    setRegion(name) { region = name; },
    request(path = "/x/dfolaredo", method = "GET") {
      return invoke((ctx) => worker.fetch(new Request("https://worker.test" + path, {
        method, headers: { Origin: "https://brownsvillewaittimes.com" },
      }), env, ctx));
    },
    cron(offsetMinutes, cron = "*/5 * * * *") {
      state.now = START + offsetMinutes * MINUTE;
      return invoke((ctx) => worker.scheduled({ cron, scheduledTime: state.now }, env, ctx));
    },
  };
}

describe("scheduled X posts", () => {
  it("regression: public X requests, including fresh=1, never call X when no posts are saved", async (t) => {
    const f = await fixture(t);
    for (const path of ["/x/dfolaredo", "/x/dfolaredo?fresh=1", "/x/dfolaredo/?fresh=1"]) {
      const res = await f.request(path);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, posts: [], fetchedAt: null, stale: true });
      assert.equal(res.headers.get("X-RateLimit-Limit"), "45");
    }
    for (const path of ["/x", "/x/other", "/x/other?fresh=1"]) await f.request(path);
    await f.request("/x/dfolaredo?fresh=1", "HEAD");
    await f.request("/x/dfolaredo?fresh=1", "POST");
    assert.equal(f.state.x, 0);
  });

  it("regression: saved X posts reach other data centers and remain readable without X calls", async (t) => {
    const f = await fixture(t);
    await f.cron(0);
    assert.equal(f.state.x, 2);
    f.setRegion("visitor");
    f.state.now = START + 45 * MINUTE;
    for (const path of ["/x/dfolaredo", "/x/dfolaredo?fresh=1"]) {
      const res = await f.request(path);
      const body = await res.json();
      assert.equal(body.posts[0].text, "Fixture post");
      assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://brownsvillewaittimes.com");
      assert.equal(res.headers.get("X-BWT-Source"), "x-stale");
    }
    f.db.broken = true;
    f.state.now += 10 * MINUTE;
    assert.equal((await (await f.request()).json()).posts.length, 1);
    assert.equal(f.state.x, 2);
  });

  it("regression: all cron triggers refresh X at most twice an hour, including midnight, and leave CBP unchanged", async (t) => {
    const f = await fixture(t);
    const refreshes = [];
    let expectedCbp = 0;
    for (let m = 0; m < 120; m += 5) {
      const triggers = ["*/5 * * * *"];
      if ([15, 30, 45].includes(m % 60)) triggers.unshift(String(m % 60) + " * * * *");
      for (const trigger of triggers) {
        const before = f.state.x;
        await f.cron(m, trigger);
        expectedCbp += 2;
        if (f.state.x !== before) refreshes.push([m, trigger, f.state.x - before]);
      }
    }
    assert.deepEqual(refreshes, [0, 30, 60, 90].map((m) => [m, "*/5 * * * *", 2]));
    assert.equal(f.state.cbp, expectedCbp);

    f.setRegion("visitor");
    await f.cron(90);
    assert.equal(f.state.x, 8, "another data center cannot repeat a claimed refresh");

    const before = f.state.cbp;
    const feed = await f.request("/?fresh=1");
    assert.equal(feed.headers.get("X-BWT-Source"), "cbp-live-fresh");
    assert.equal(f.state.cbp, before + 1);
  });

  it("regression: failed X refreshes keep the last good posts and do not retry within 30 minutes", async (t) => {
    const f = await fixture(t);
    await f.cron(0);
    const first = await (await f.request()).json();
    f.state.xFail = true;
    await f.cron(30);
    assert.equal(f.state.x, 3);
    await f.cron(30);
    await f.cron(35);
    for (const path of ["/x/dfolaredo", "/x/dfolaredo?fresh=1"]) {
      assert.deepEqual((await (await f.request(path)).json()).posts, first.posts);
    }
    assert.equal(f.state.x, 3);

    f.state.xFail = false;
    f.db.broken = true;
    await f.cron(60);
    assert.equal(f.state.x, 3, "no paid request if the refresh slot cannot be claimed");
    f.cachesByRegion.cron.entries.clear();
    assert.deepEqual((await (await f.request()).json()).posts, []);
    assert.equal(f.state.x, 3);
  });

  it("regression: without D1, Cache API still stores scheduled posts and blocks duplicate refreshes", async (t) => {
    const f = await fixture(t, false);
    await f.cron(30);
    await f.cron(30);
    assert.equal(f.state.x, 2);
    f.state.now += 20 * MINUTE;
    assert.equal((await (await f.request("/x/dfolaredo?fresh=1")).json()).posts.length, 1);
    assert.equal(f.state.x, 2);
  });
});

describe("scheduled workflow dispatch", () => {
  it("regression: scheduled runs no longer call GitHub for the deleted freshness workflow, and all crons still refresh CBP", async (t) => {
    const f = await fixture(t, false);
    f.env.GITHUB_DISPATCH_TOKEN = "fixture-token";
    const config = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    const crons = JSON.parse(/^crons\s*=\s*(.+)$/m.exec(config)[1]);
    assert.deepEqual(crons, ["*/5 * * * *", "15 * * * *", "30 * * * *", "45 * * * *"]);
    for (const minute of [15, 30, 45, 60]) {
      for (const cron of crons) await f.cron(minute, cron);
    }
    assert.deepEqual(f.state.github, []);
    assert.equal(f.state.cbp, 4 * crons.length * 2);
  });
});
