#!/usr/bin/env node
"use strict";

// Exercises the bwt:current block of home.js: is a bridge's report for this hour, and which bridges
// does bwt-live.json fill in when the live proxy is late. Fixed clock, no network.

var assert = require("assert");
var fs = require("fs");
var path = require("path");

var src = fs.readFileSync(path.join(__dirname, "..", "home.js"), "utf8");
function between(start, end) {
  var part = src.split(start)[1];
  assert(part, "home.js must keep " + start.trim());
  return part.split(end)[0];
}
var clock = "function normalizeCbpClock(when) {" + between("function normalizeCbpClock(when) {", "/**\n     * Newest report stamp");
var block = between("// bwt:current-start", "// bwt:current-end");
var api = new Function(clock + block + "\nreturn { brownsvilleNow: brownsvilleNow, isCurrentItem: isCurrentItem, fillLateItems: fillLateItems };")();

function item(name, date, time, minutes) {
  return "<item><title>Brownsville - " + name + "</title><description>Date: " + date +
    " <br/>General Lanes: " + (time ? "At " + time + " CST " + minutes + " min delay" : "Update Pending") + "</description></item>";
}
function now(y, mo, d, h, mi) { return api.brownsvilleNow(Date.UTC(y, mo - 1, d, h + 6, mi)); }

var twoThirty = now(2026, 12, 10, 14, 30);
assert.deepStrictEqual(twoThirty, { date: "12/10/2026", minutes: 14 * 60 + 30 }, "Brownsville time, not the phone's");

function current(date, time, at) { return api.isCurrentItem(item("Gateway", date, time, 5), at); }
assert.strictEqual(current("12/10/2026", "2:00 pm", twoThirty), true);
assert.strictEqual(current("12/10/2026", "1:00 pm", twoThirty), false, "last hour's report is late");
assert.strictEqual(current("12/10/2026", "3:00 pm", now(2026, 12, 10, 14, 50)), true, "CBP can post early");
assert.strictEqual(current("12/10/2026", "", twoThirty), false, "Update Pending is not a report");
// Regression: an updater that stopped a day ago looks current at the same clock hour.
assert.strictEqual(current("12/9/2026", "2:00 pm", twoThirty), false);
// Regression: noon and midnight wording, and last night's 11 pm under the new date.
assert.strictEqual(current("12/10/2026", "Noon", now(2026, 12, 10, 12, 5)), true);
assert.strictEqual(current("12/11/2026", "Midnight", now(2026, 12, 11, 0, 5)), true);
assert.strictEqual(current("12/11/2026", "11:00 pm", now(2026, 12, 11, 0, 5)), false);

// Regression: the proxy's older RSS wipes out a JSON-sourced bridge, or an old bwt-live.json replaces newer RSS.
var D = "12/10/2026";
var proxy = "<rss><channel>" + item("B&amp;M", D, "1:00 pm", 11) + item("Gateway", D, "2:00 pm", 12) +
  item("Los Indios", D, "1:00 pm", 13) + "</channel></rss>";
var live = "<rss><channel>" + item("B&amp;M", D, "2:00 pm", 21) + item("Gateway", D, "2:00 pm", 22) +
  item("Los Indios", D, "12:00 pm", 23) + "</channel></rss>";
var merged = api.fillLateItems(proxy, live, twoThirty);
assert.deepStrictEqual(merged.match(/\d+(?= min delay)/g), ["21", "12", "13"]);

console.log("live feed: OK");
