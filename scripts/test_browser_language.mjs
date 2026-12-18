#!/usr/bin/env node
// The language a page starts in: a saved choice wins, otherwise the browser's language list decides.
// Runs the early <head> script of every page in a fake browser. No network, no clock: node scripts/test_browser_language.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGES = ["index.html", "bm/index.html", "gateway/index.html", "veterans/index.html", "los-indios/index.html", "privacy/index.html"];

function bootScript(file) {
  const html = fs.readFileSync(path.join(ROOT, file), "utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.includes('"bwt-lang"'));
  assert.equal(scripts.length, 1, `${file}: exactly one early language script`);
  return scripts[0];
}

function run(file, { stored = null, languages, language, search = "", storageThrows = false } = {}) {
  const store = new Map(stored === null ? [] : [["bwt-lang", stored]]);
  const root = { lang: "en", setAttribute() {} };
  const navigator = {};
  if (languages !== undefined) navigator.languages = languages;
  if (language !== undefined) navigator.language = language;
  const ctx = {
    document: { documentElement: root },
    navigator,
    location: { search },
    URLSearchParams,
    window: { matchMedia: () => ({ matches: false }) },
    localStorage: {
      getItem(k) { if (storageThrows) throw new Error("private mode"); return store.has(k) ? store.get(k) : null; },
      setItem(k, v) { if (storageThrows) throw new Error("private mode"); store.set(k, v); },
    },
  };
  vm.runInNewContext(bootScript(file), ctx);
  return { lang: root.lang, saved: store.get("bwt-lang") ?? null };
}

for (const file of PAGES) {
  const t = (label, opts, lang, saved = null) => {
    const r = run(file, opts);
    assert.equal(r.lang, lang, `${file}: ${label}`);
    assert.equal(r.saved, saved, `${file}: ${label} (saved choice)`);
  };
  // Browser language, nothing saved: the first Spanish-or-English entry wins. The guess is never saved.
  t("es-MX", { languages: ["es-MX"] }, "es");
  t("es", { languages: ["es"] }, "es");
  t("es-419 then en", { languages: ["es-419", "en-US"] }, "es");
  t("en-US", { languages: ["en-US"] }, "en");
  t("en-US then es", { languages: ["en-US", "es"] }, "en");
  t("fr then es", { languages: ["fr-FR", "es-ES"] }, "es");
  t("only fr", { languages: ["fr-FR"] }, "en");
  t("upper case ES", { languages: ["ES-mx"] }, "es");
  t("no languages list, language es", { language: "es-US" }, "es");
  t("empty languages list, language es", { languages: [], language: "es" }, "es");
  t("nothing at all", {}, "en");
  t("garbage entries", { languages: [undefined, null, "", "x"] }, "en");
  // A saved choice always wins over the browser.
  t("saved en, browser es", { stored: "en", languages: ["es-MX"] }, "en", "en");
  t("saved es, browser en", { stored: "es", languages: ["en-US"] }, "es", "es");
  t("saved junk is ignored", { stored: "fr", languages: ["es"] }, "es", "fr");
  // Private mode (storage throws): still follows the browser.
  t("storage throws, es", { storageThrows: true, languages: ["es-MX"] }, "es");
  t("storage throws, en", { storageThrows: true, languages: ["en-US"] }, "en");
  // The ?lang= link parameter still works on the pages that read it (not privacy) and is saved.
  if (file !== "privacy/index.html") {
    t("?lang=en beats browser es", { search: "?lang=en", languages: ["es-MX"] }, "en", "en");
    t("?lang=es beats browser en", { search: "?lang=es", languages: ["en-US"] }, "es", "es");
    t("?lang=fr is ignored", { search: "?lang=fr", languages: ["es-MX"] }, "es");
  }
}

// home.js applies the same rule to its own state (a saved choice overrides it).
{
  const js = fs.readFileSync(path.join(ROOT, "home.js"), "utf8");
  const fn = /function browserLang\(\) \{[\s\S]*?\n    \}\n/.exec(js);
  assert.ok(fn, "home.js has browserLang()");
  const pick = (nav) => vm.runInNewContext(`${fn[0]}; browserLang()`, { navigator: nav, String });
  assert.equal(pick({ languages: ["es-MX"] }), "es");
  assert.equal(pick({ languages: ["fr", "en-GB"] }), "en");
  assert.equal(pick({ languages: ["fr-CA", "es"] }), "es");
  assert.equal(pick({ language: "es-US" }), "es");
  assert.equal(pick({}), "en");
  assert.match(js, /let currentLang = browserLang\(\);\n\s+try \{\n\s+const savedLang = localStorage\.getItem\(LANG_KEY\);\n\s+if \(savedLang === "es" \|\| savedLang === "en"\) currentLang = savedLang;/);
}

console.log("browser language: OK");
