#!/usr/bin/env node
"use strict";

// Exercises raceLiveAndMirror() from index.html with hand-resolved promises,
// so every timing case is fixed and nothing depends on the clock or network.

var assert = require("assert");
var fs = require("fs");
var path = require("path");

var html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
var block = html.split("// bwt:race-start")[1];
assert(block, "index.html must keep the bwt:race-start marker");
block = block.split("// bwt:race-end")[0];
var raceLiveAndMirror = new Function(block + "\nreturn raceLiveAndMirror;")();

assert(/const LIVE_HEAD_START_MS = \d+;/.test(html), "head start must be a named constant");
assert(html.indexOf("headStartMs: LIVE_HEAD_START_MS") !== -1, "loadData must pass the head start");
assert(/!manual && !lastIsLive/.test(html), "race only when nothing live is on screen and not a manual refresh");

function deferred() {
  var d = {};
  d.promise = new Promise(function (res, rej) { d.resolve = res; d.reject = rej; });
  return d;
}
function tick() {
  return new Promise(function (r) { setImmediate(r); });
}

var LIVE = { id: "liveProxy", live: true };
var MIRROR = { id: "cachedMirror", live: false };

function setup() {
  var s = { live: deferred(), mirror: deferred(), timer: deferred(), shown: [], errors: [], fetched: [] };
  s.deps = {
    headStartMs: 1500,
    wait: function (ms) { assert.strictEqual(ms, 1500); return s.timer.promise; },
    fetchSource: function (src) { s.fetched.push(src.id); return src.live ? s.live.promise : s.mirror.promise; },
    onResult: function (r) { s.shown.push(r.src.id); },
    onError: function (src) { s.errors.push(src.id); }
  };
  s.run = raceLiveAndMirror(LIVE, MIRROR, s.deps);
  return s;
}
function ok(src) { return { src: src, text: "<item>", data: { items: [1] } }; }

async function main() {
  // 1. Worker answers within the head start: mirror is never requested.
  var s = setup();
  s.live.resolve(ok(LIVE));
  assert.strictEqual(await s.run, true);
  s.timer.resolve();
  await tick();
  assert.deepStrictEqual(s.shown, ["liveProxy"]);
  assert.deepStrictEqual(s.fetched, ["liveProxy"]);

  // 2. Worker slow, mirror first, Worker later: mirror shown, then upgraded to live.
  s = setup();
  s.timer.resolve();
  await tick();
  assert.deepStrictEqual(s.fetched, ["liveProxy", "cachedMirror"]);
  s.mirror.resolve(ok(MIRROR));
  await tick();
  assert.deepStrictEqual(s.shown, ["cachedMirror"], "mirror must show before the Worker answers");
  s.live.resolve(ok(LIVE));
  assert.strictEqual(await s.run, true);
  assert.deepStrictEqual(s.shown, ["cachedMirror", "liveProxy"]);

  // 3. Worker slow then fails: mirror stays on screen.
  s = setup();
  s.timer.resolve();
  await tick();
  s.mirror.resolve(ok(MIRROR));
  await tick();
  s.live.reject(new Error("timeout"));
  assert.strictEqual(await s.run, true);
  assert.deepStrictEqual(s.shown, ["cachedMirror"]);
  assert.deepStrictEqual(s.errors, ["liveProxy"]);

  // 4. Worker slow but beats the mirror: a late mirror never replaces live.
  s = setup();
  s.timer.resolve();
  await tick();
  s.live.resolve(ok(LIVE));
  assert.strictEqual(await s.run, true);
  s.mirror.resolve(ok(MIRROR));
  await tick();
  assert.deepStrictEqual(s.shown, ["liveProxy"]);

  // 5. Worker fails fast: mirror requested right away and shown.
  s = setup();
  s.live.reject(new Error("HTTP 500"));
  await tick();
  assert.deepStrictEqual(s.fetched, ["liveProxy", "cachedMirror"]);
  s.mirror.resolve(ok(MIRROR));
  assert.strictEqual(await s.run, true);
  assert.deepStrictEqual(s.shown, ["cachedMirror"]);

  // 6. Both fail: nothing shown, caller falls back to the next source.
  s = setup();
  s.timer.resolve();
  await tick();
  s.mirror.reject(new Error("404"));
  await tick();
  s.live.reject(new Error("timeout"));
  assert.strictEqual(await s.run, false);
  assert.deepStrictEqual(s.shown, []);
  assert.deepStrictEqual(s.errors.sort(), ["cachedMirror", "liveProxy"]);

  // 7. Worker slow, its error arrives before the mirror's success: mirror still shown.
  s = setup();
  s.timer.resolve();
  await tick();
  s.live.reject(new Error("HTTP 502"));
  await tick();
  s.mirror.resolve(ok(MIRROR));
  assert.strictEqual(await s.run, true);
  assert.deepStrictEqual(s.shown, ["cachedMirror"]);

  console.log("feed race: OK");
}

main().catch(function (e) { console.error(e); process.exit(1); });
