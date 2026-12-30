#!/usr/bin/env node
"use strict";

// Regression: iPhone Home Screen / tab resume left wait times stale until the
// 5-minute auto-refresh timer expired, so people had to tap Refresh.
// visibilitychange used to load only when Date.now() >= nextRefreshAt, and
// there was no pageshow handler for a persisted bfcache restore.
//
// Exercises createResumeRefresh() from home.js with a fake clock. No network.

var assert = require("assert");
var fs = require("fs");
var path = require("path");

var src = fs.readFileSync(path.join(__dirname, "..", "home.js"), "utf8");
var block = src.split("// bwt:resume-start")[1];
assert(block, "home.js must keep the bwt:resume-start marker");
block = block.split("// bwt:resume-end")[0];
var exported = new Function(block + "\nreturn { createResumeRefresh: createResumeRefresh, RESUME_THROTTLE_MS: RESUME_THROTTLE_MS };")();
var createResumeRefresh = exported.createResumeRefresh;
var RESUME_THROTTLE_MS = exported.RESUME_THROTTLE_MS;

assert.strictEqual(RESUME_THROTTLE_MS, 30 * 1000, "resume throttle must be about 30 seconds");
assert(src.indexOf("lastLoadStartedAt = Date.now()") !== -1, "loadData must record when a load starts");
assert(src.indexOf('window.addEventListener("pageshow"') !== -1, "home.js must listen for pageshow");
assert(/loadData\(true\)/.test(block), "resume refresh must call loadData(true)");

function setup(partial) {
  var state = {
    now: 1 * 60 * 60 * 1000,
    visible: true,
    loading: false,
    lastLoadStartedAt: 1 * 60 * 60 * 1000 - 2 * 60 * 1000,
    loads: []
  };
  Object.assign(state, partial || {});
  state.controller = createResumeRefresh({
    now: function () { return state.now; },
    isVisible: function () { return state.visible; },
    isLoading: function () { return state.loading; },
    getLastLoadStartedAt: function () { return state.lastLoadStartedAt; },
    loadData: function (fromAuto) {
      state.loads.push(fromAuto);
      state.loading = true;
      state.lastLoadStartedAt = state.now;
    }
  });
  return state;
}

// 1. Coming back to the page before the 5-minute timer expires still loads.
var resume = setup({ visible: false });
resume.visible = true;
resume.controller.onVisibilityChange();
assert.deepStrictEqual(resume.loads, [true], "visibility resume before the timer expires must load");

// 2. A second resume inside the throttle window does not load again.
var throttled = setup({
  lastLoadStartedAt: 1 * 60 * 60 * 1000 - 10 * 1000
});
throttled.controller.onVisibilityChange();
assert.deepStrictEqual(throttled.loads, [], "resume within the throttle window must not load");

// 3. A persisted pageshow (bfcache / Home Screen restore) loads even if the timer is running.
var restored = setup({ visible: true });
restored.controller.onPageShow({ persisted: true });
assert.deepStrictEqual(restored.loads, [true], "persisted pageshow must load");

// First pageshow is not a restore; the boot loadData() already ran.
var firstShow = setup();
firstShow.controller.onPageShow({ persisted: false });
assert.deepStrictEqual(firstShow.loads, [], "non-persisted pageshow must not load");

// In-flight load: do not start a second fetch.
var busy = setup({ loading: true });
busy.controller.onVisibilityChange();
assert.deepStrictEqual(busy.loads, [], "resume must not start a second load while one is in flight");

// Hidden tab: visibilitychange must not load.
var hidden = setup({ visible: false });
hidden.controller.onVisibilityChange();
assert.deepStrictEqual(hidden.loads, [], "hidden visibilitychange must not load");

// Double-fire: visibilitychange then persisted pageshow share the throttle.
var both = setup({ visible: false });
both.visible = true;
both.controller.onVisibilityChange();
both.controller.onPageShow({ persisted: true });
assert.deepStrictEqual(both.loads, [true], "visibilitychange and pageshow must not double-load");

console.log("resume refresh: OK");
