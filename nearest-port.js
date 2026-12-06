/* Nearest port of entry + remembered bridge for the BWT homepage.
   Pure helpers (no DOM) so they run in node tests too.
   - parsePorts / pickNearestPort: nearest U.S. land port with a published
     passenger-vehicle wait, from CBP's national feed (data/bwt-all.xml) and
     BWT_PORT_META coordinates (port-meta.js).
   - bridge store: the visitor's chosen Brownsville bridge, kept in localStorage
     so it shows first without asking for location. */
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.BwtNearest = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  var BRIDGE_KEY = "bwt-my-bridge";
  var BRIDGES = ["B&M", "Gateway", "Veterans", "Los Indios"];
  // Past this many miles from the closest Brownsville bridge, the homepage
  // shows the nearest port anywhere instead.
  var FAR_FROM_BROWNSVILLE_MI = 30;

  function decode(s) {
    return String(s || "")
      .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim();
  }

  // Plain <name>…</name> only: CBP writes empty fields as <name />, which must
  // not match (a looser pattern would run on into the next lane's value).
  function tag(block, name) {
    var m = new RegExp("<" + name + ">([\\s\\S]*?)</" + name + ">").exec(block);
    return m ? m[1] : "";
  }

  // Only "delay" / "no delay" carry a real number; "Update Pending",
  // "Lanes Closed" and "N/A" do not.
  function laneWait(group, laneTag) {
    var lane = tag(group, laneTag);
    if (!lane) return null;
    var status = decode(tag(lane, "operational_status"));
    var delay = decode(tag(lane, "delay_minutes"));
    if (!/^(no delay|delay)$/i.test(status) || !/^\d+$/.test(delay)) return null;
    var open = decode(tag(lane, "lanes_open"));
    return { minutes: Number(delay), lanesOpen: /^\d+$/.test(open) ? Number(open) : null };
  }

  /** CBP national XML -> [{ id, portName, crossing, border, status, wait }] */
  function parsePorts(xmlText) {
    var out = [];
    var re = /<port>([\s\S]*?)<\/port>/g;
    var m;
    while ((m = re.exec(String(xmlText || "")))) {
      var block = m[1];
      var passenger = tag(block, "passenger_vehicle_lanes");
      out.push({
        id: decode(tag(block, "port_number")),
        portName: decode(tag(block, "port_name")),
        crossing: decode(tag(block, "crossing_name")),
        border: /canadian/i.test(tag(block, "border")) ? "canadian" : "mexican",
        status: decode(tag(block, "port_status")),
        wait: passenger ? laneWait(passenger, "standard_lanes") : null
      });
    }
    return out;
  }

  function haversineMiles(a, b) {
    var R = 3958.8;
    var toRad = function (d) { return d * Math.PI / 180; };
    var dLat = toRad(b.lat - a.lat);
    var dLng = toRad(b.lng - a.lng);
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  /**
   * Closest port that is open and has a numeric passenger-vehicle wait.
   * Ports missing from meta (no coordinates) are skipped.
   */
  function pickNearestPort(ports, meta, geo) {
    if (!geo || !isFinite(geo.lat) || !isFinite(geo.lng) || !ports || !meta) return null;
    var best = null;
    for (var i = 0; i < ports.length; i++) {
      var p = ports[i];
      var m = meta[p.id];
      if (!m || !isFinite(m.lat) || !isFinite(m.lng)) continue;
      if (/closed/i.test(p.status) || !p.wait) continue;
      var miles = haversineMiles(geo, { lat: m.lat, lng: m.lng });
      if (!best || miles < best.miles) {
        var name = p.portName || m.port || "";
        var crossing = p.crossing && p.crossing !== name ? p.crossing : "";
        best = { id: p.id, name: name, crossing: crossing, miles: miles, wait: p.wait.minutes };
      }
    }
    return best;
  }

  /** True when the visitor is far enough from Brownsville to show the nearest port instead. */
  function isFarFromBrownsville(brownsvillePick) {
    return !brownsvillePick || !(brownsvillePick.miles <= FAR_FROM_BROWNSVILLE_MI);
  }

  function createBridgeStore(storage) {
    return {
      get: function () {
        try {
          var v = storage && storage.getItem(BRIDGE_KEY);
          return BRIDGES.indexOf(v) >= 0 ? v : null;
        } catch (e) { return null; }
      },
      set: function (short) {
        try {
          if (!storage) return;
          if (BRIDGES.indexOf(short) >= 0) storage.setItem(BRIDGE_KEY, short);
          else storage.removeItem(BRIDGE_KEY);
        } catch (e) { /* private mode */ }
      }
    };
  }

  /** Sort comparator helper: chosen bridge first, then by name. */
  function bridgeOrder(chosen) {
    return function (aShort, bShort) {
      var a = String(aShort || ""), b = String(bShort || "");
      if (chosen && a === chosen && b !== chosen) return -1;
      if (chosen && b === chosen && a !== chosen) return 1;
      return a.toLowerCase().localeCompare(b.toLowerCase());
    };
  }

  return {
    BRIDGES: BRIDGES.slice(),
    BRIDGE_KEY: BRIDGE_KEY,
    FAR_FROM_BROWNSVILLE_MI: FAR_FROM_BROWNSVILLE_MI,
    parsePorts: parsePorts,
    pickNearestPort: pickNearestPort,
    isFarFromBrownsville: isFarFromBrownsville,
    createBridgeStore: createBridgeStore,
    bridgeOrder: bridgeOrder,
    haversineMiles: haversineMiles
  };
});
