#!/usr/bin/env node
"use strict";
// nearest-port.js: national feed parsing, nearest port choice, bridge memory.
// Fixed inputs only (no network, no clock): node scripts/test_nearest_port.js

var assert = require("assert");
var fs = require("fs");
var path = require("path");
var N = require(path.join(__dirname, "..", "nearest-port.js"));

function lane(status, delay, open) {
  return "<standard_lanes><operational_status>" + status + "</operational_status><update_time />" +
    (delay == null ? "<delay_minutes />" : "<delay_minutes>" + delay + "</delay_minutes>") +
    (open == null ? "<lanes_open />" : "<lanes_open>" + open + "</lanes_open>") + "</standard_lanes>";
}
function port(id, name, crossing, status, passengerLane) {
  return "<port><port_number>" + id + "</port_number><border>Mexican Border</border>" +
    "<port_name>" + name + "</port_name><crossing_name>" + crossing + "</crossing_name>" +
    "<port_status>" + status + "</port_status>" +
    "<commercial_vehicle_lanes>" + lane("delay", "99", "1") + "</commercial_vehicle_lanes>" +
    "<passenger_vehicle_lanes><maximum_lanes>4</maximum_lanes>" + passengerLane +
    "<ready_lanes><operational_status>delay</operational_status><delay_minutes>1</delay_minutes></ready_lanes>" +
    "</passenger_vehicle_lanes></port>";
}

// --- parsing ---
var xml = "<border_wait_time>" +
  port("A", "Alpha", "Bridge One", "Open", lane("delay", "40", "3")) +
  port("B", "Beta", "Beta", "Open", lane("no delay", "0", "2")) +
  port("C", "Gamma &amp; Co", "Old", "Open", lane("Update Pending", null, null)) +
  port("D", "Delta", "D", "Open", lane("Lanes Closed", null, null)) +
  port("E", "Echo", "E", "Closed", lane("delay", "5", "1")) +
  port("F", "Fox", "F", "Open", lane("N/A", null, null)) +
  "</border_wait_time>";
var ports = N.parsePorts(xml);
assert.strictEqual(ports.length, 6);
assert.deepStrictEqual(ports[0].wait, { minutes: 40, lanesOpen: 3 }, "passenger general lane, not commercial (99) or ready (1)");
assert.deepStrictEqual(ports[1].wait, { minutes: 0, lanesOpen: 2 }, "no delay = 0 min is a real wait");
assert.strictEqual(ports[2].wait, null, "Update Pending has no number");
assert.strictEqual(ports[2].portName, "Gamma & Co", "entities decoded");
assert.strictEqual(ports[3].wait, null, "Lanes Closed has no number");
assert.strictEqual(ports[5].wait, null, "N/A has no number");
// Empty <delay_minutes /> must not borrow the next lane's value.
var trap = "<port><port_number>T</port_number><port_status>Open</port_status><passenger_vehicle_lanes>" +
  "<standard_lanes><operational_status>delay</operational_status><delay_minutes /></standard_lanes>" +
  "<ready_lanes><operational_status>delay</operational_status><delay_minutes>7</delay_minutes></ready_lanes>" +
  "</passenger_vehicle_lanes></port>";
assert.strictEqual(N.parsePorts(trap)[0].wait, null);
assert.deepStrictEqual(N.parsePorts(""), []);

// --- nearest choice ---
var meta = {
  A: { lat: 27.50, lng: -99.50 },
  B: { lat: 26.10, lng: -98.20 },
  C: { lat: 26.0001, lng: -98.0001 }, // closest, but no published wait
  D: { lat: 26.0002, lng: -98.0002 }, // lanes closed
  E: { lat: 26.0003, lng: -98.0003 }, // port closed
  F: { lat: 26.0004, lng: -98.0004 }
};
var near = N.pickNearestPort(ports, meta, { lat: 26.0, lng: -98.0 });
assert.strictEqual(near.id, "B", "skips ports with no wait, closed lanes or a closed port");
assert.strictEqual(near.crossing, "", "crossing hidden when it repeats the port name");
assert.strictEqual(near.wait, 0);
assert.ok(near.miles > 10 && near.miles < 20);
var laredo = N.pickNearestPort(ports, meta, { lat: 27.5, lng: -99.5 });
assert.strictEqual(laredo.id, "A");
assert.strictEqual(laredo.crossing, "Bridge One");
assert.strictEqual(N.pickNearestPort(ports, {}, { lat: 26, lng: -98 }), null, "no coordinates -> nothing");
assert.strictEqual(N.pickNearestPort(ports, meta, null), null);
assert.strictEqual(N.pickNearestPort(ports, meta, { lat: NaN, lng: 1 }), null);

// --- far from Brownsville ---
assert.strictEqual(N.isFarFromBrownsville(null), true, "no Brownsville bridge with a wait -> look further");
assert.strictEqual(N.isFarFromBrownsville({ miles: 3 }), false);
assert.strictEqual(N.isFarFromBrownsville({ miles: N.FAR_FROM_BROWNSVILLE_MI }), false);
assert.strictEqual(N.isFarFromBrownsville({ miles: N.FAR_FROM_BROWNSVILLE_MI + 0.1 }), true);

// --- bridge memory ---
function mem() {
  var d = {};
  return { getItem: function (k) { return k in d ? d[k] : null; }, setItem: function (k, v) { d[k] = String(v); }, removeItem: function (k) { delete d[k]; }, d: d };
}
var m = mem();
var store = N.createBridgeStore(m);
assert.strictEqual(store.get(), null);
store.set("Veterans");
assert.strictEqual(store.get(), "Veterans");
store.set("Nowhere");
assert.strictEqual(store.get(), null, "unknown name clears the choice");
m.setItem(N.BRIDGE_KEY, "<script>");
assert.strictEqual(store.get(), null, "tampered storage is ignored");
var broken = N.createBridgeStore({ getItem: function () { throw new Error("private"); }, setItem: function () { throw new Error("private"); } });
assert.strictEqual(broken.get(), null);
broken.set("B&M");
assert.deepStrictEqual(N.BRIDGES, ["B&M", "Gateway", "Veterans", "Los Indios"]);

// --- grid order ---
var names = ["Veterans", "B&M", "Los Indios", "Gateway"];
assert.deepStrictEqual(names.slice().sort(N.bridgeOrder(null)), ["B&M", "Gateway", "Los Indios", "Veterans"]);
assert.deepStrictEqual(names.slice().sort(N.bridgeOrder("Veterans")), ["Veterans", "B&M", "Gateway", "Los Indios"]);

// --- real national feed + real coordinates ---
var root = path.join(__dirname, "..");
var realPorts = N.parsePorts(fs.readFileSync(path.join(root, "data", "bwt-all.xml"), "utf8"));
assert.ok(realPorts.length > 50, "national feed parsed");
var sandbox = { window: {} };
new Function("window", fs.readFileSync(path.join(root, "port-meta.js"), "utf8"))(sandbox.window);
var realMeta = sandbox.window.BWT_PORT_META;
var missing = realPorts.filter(function (p) { return !realMeta[p.id]; }).map(function (p) { return p.id; });
assert.deepStrictEqual(missing, [], "every port in the feed has coordinates");

// --- page wiring ---
var html = fs.readFileSync(path.join(root, "index.html"), "utf8");
var js = html + (fs.existsSync(path.join(root, "home.js")) ? fs.readFileSync(path.join(root, "home.js"), "utf8") : "");
assert.ok(/<script src="nearest-port\.js\?v=\d+"><\/script>/.test(html), "page loads nearest-port.js");
assert.ok(html.indexOf('id="bridgePick"') !== -1, "picker markup present");
assert.ok(/event\.stopPropagation\(\);\s*\/\/[^\n]*\n?[\s\S]{0,120}closest\("button\[data-bridge\]"\)/.test(js) ||
  /bridgePick\.addEventListener\("click", function \(event\) \{[\s\S]{0,200}event\.stopPropagation\(\)/.test(js),
  "picker taps must not bubble to the leave card's location request");
["statLeaveNearestPort", "pickBridge", "myBridgeKicker", "myBridgeHint", "myBridgeNoWait", "myBridgeChosenAria"].forEach(function (k) {
  var count = (js.match(new RegExp("\\b" + k + ": \"", "g")) || []).length;
  assert.strictEqual(count, 2, k + " needs English and Spanish text");
});
var sw = fs.readFileSync(path.join(root, "sw.js"), "utf8");
assert.ok(/"\.\/nearest-port\.js\?v=\d+"/.test(sw), "offline shell precaches nearest-port.js");
assert.ok(/ nearest-port\.js /.test(fs.readFileSync(path.join(root, "scripts", "stage-site.sh"), "utf8")), "stage-site copies nearest-port.js");

console.log("nearest port: OK");
