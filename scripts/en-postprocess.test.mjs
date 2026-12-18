import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { load } from "cheerio";

const postprocess = fileURLToPath(new URL("./en-postprocess.mjs", import.meta.url));
const usbRewrite = fileURLToPath(new URL("./usb-rewrite.mjs", import.meta.url));
const hashOf = (text) => createHash("sha256").update(text).digest("hex");

const mock = [
  'import assert from "node:assert/strict";',
  'import { appendFileSync } from "node:fs";',
  'import fs from "node:fs/promises";',
  'import { syncBuiltinESMExports } from "node:module";',
  'if (process.env.MOCK_EXFAT) {',
  '  fs.link = async () => { throw Object.assign(new Error("Hard links unavailable"), { code: "EISDIR" }); };',
  '  syncBuiltinESMExports();',
  '}',
  'globalThis.fetch = async (input, options) => {',
  '  const url = new URL(input);',
  '  assert.equal(url.host, "deepl.test");',
  '  const body = options.body ? JSON.parse(options.body) : null;',
  '  appendFileSync(process.env.MOCK_TRACE, JSON.stringify({ route: url.pathname, method: options.method, body }) + "\\n");',
  '  if (url.pathname === "/v2/translate") {',
  '    assert.equal(body.show_billed_characters, true);',
  '    assert.ok(Array.isArray(body.text) && body.text.length > 0 && body.text.length <= 50);',
  '    const translations = body.text.map((source, index) => {',
  '      let text = source.split(/(<[^>]+>)/).map((part, i) => i % 2 ? part : part',
  '        .replaceAll("Nadpis", "Heading").replaceAll("První", "First")',
  '        .replaceAll("Druhý", "Second").replaceAll("Třetí", "Third")',
  '        .replaceAll("Čtvrtý", "Fourth").replaceAll("Odkaz", "Link")',
  '        .replaceAll("Předmět", "Subject").replaceAll("Obsah", "Content")).join("");',
  '      if (process.env.MOCK_ADD_BREAK && source.includes("Předmět")) text += "<br>";',
  '      return { text, ...(!process.env.MOCK_OMIT_BILLING && { billed_characters: 7 + index }) };',
  '    });',
  '    return Response.json({ translations });',
  '  }',
  '  const glossary = { glossary_id: "fixture-cs-en", name: "vojtamaur.cz CS-EN", dictionaries: [{ source_lang: "cs", target_lang: "en" }] };',
  '  if (url.pathname === "/v3/glossaries") {',
  '    return Response.json(options.method === "POST" ? glossary : { glossaries: [glossary] });',
  '  }',
  '  if (url.pathname === "/v3/glossaries/fixture-cs-en") return Response.json(glossary);',
  '  if (url.pathname === "/v3/glossaries/fixture-cs-en/entries") return Response.json({ dictionaries: [{ entries: "" }] });',
  '  if (url.pathname === "/v3/glossaries/fixture-cs-en/dictionaries") return Response.json(glossary);',
  '  throw new Error("Unexpected mock endpoint " + url.pathname);',
  '};'
].join("\n");

async function fixture(t) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "vojta-i18n-test-"));
  t.after(() => rm(cwd, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 }));
  const cacheDir = path.join(cwd, "translations", "en");
  const glossaryFile = path.join(cwd, "translations", "glossary-cs-en.tsv");
  const mockFile = path.join(cwd, "mock-deepl.mjs");
  const traceFile = path.join(cwd, "trace.jsonl");
  const usageFile = path.join(cwd, "usage.jsonl");
  await mkdir(cacheDir, { recursive: true });
  await writeFile(mockFile, mock);
  const glossary = (entries) => writeFile(glossaryFile, entries + "\n");
  await glossary("nezávislé heslo\tunrelated entry");

  function htmlPath(slug, target) {
    return target === "usb"
      ? path.join(cwd, "dist-usb", "en", slug + ".html")
      : path.join(cwd, "dist", "en", slug, "index.html");
  }

  return {
    cwd,
    cacheDir,
    usageFile,
    glossary,
    async page(body, { slug = "fixture", target = "web", description = "" } = {}) {
      const file = htmlPath(slug, target);
      await mkdir(path.dirname(file), { recursive: true });
      const meta = description ? '<meta name="description" content="' + description + '">' : "";
      await writeFile(file, '<!doctype html><html lang="en"><head><title>Nadpis | Vojta Maur</title>' +
        meta + '</head><body><article data-i18n="translate">' + body + '</article></body></html>');
    },
    async output({ slug = "fixture", target = "web" } = {}) {
      return load(await readFile(htmlPath(slug, target), "utf8"));
    },
    async cacheEntries() {
      const entries = await readdir(cacheDir);
      return Promise.all(entries.filter((file) => file.endsWith(".json")).map(async (filename) => {
        const file = path.join(cacheDir, filename);
        return { file, data: JSON.parse(await readFile(file, "utf8")) };
      }));
    },
    async run(options = {}) {
      const { target = "web", ...overrides } = options;
      await writeFile(traceFile, "");
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/^(?:EN_|DEEPL_|MOCK_|NODE_OPTIONS$|BUILD_TARGET$|DIST_DIR$)/i.test(key)));
      Object.assign(env, {
        DEEPL_AUTH_KEY: "offline-test-auth-key:fx",
        DEEPL_API_URL: "https://deepl.test/v2/translate",
        DEEPL_GLOSSARY_API_URL: "https://deepl.test/v3/glossaries",
        DIST_DIR: target === "usb" ? "dist-usb" : "dist",
        BUILD_TARGET: target,
        EN_CACHE_DIR: cacheDir,
        EN_USAGE_LOG: usageFile,
        MOCK_TRACE: traceFile
      }, overrides);

      const result = spawnSync(process.execPath, ["--import", pathToFileURL(mockFile).href, postprocess], {
        cwd, env, encoding: "utf8", timeout: 25_000, windowsHide: true
      });
      if (result.error) throw result.error;
      const trace = (await readFile(traceFile, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
      const requests = trace.filter(({ route }) => route === "/v2/translate");
      return {
        status: result.status,
        log: result.stdout + result.stderr,
        trace,
        requests,
        sent: requests.flatMap(({ body }) => body.text)
      };
    }
  };
}

function success(result) {
  assert.equal(result.status, 0, result.log);
  return result;
}

function sourceIncludes(sent, source) {
  assert.equal(sent.length, 1, JSON.stringify(sent));
  assert.ok(sent[0].includes(source), sent[0]);
}

async function legacyCache(f, {
  source, translated, slug = "fixture", storedPurpose = "html-region", ...flags
}) {
  const page = "/en/" + slug + "/";
  const key = hashOf([
    "schema:2", "purpose:" + storedPurpose, "route:" + page, "CS->EN-US", "glossary:none",
    "tag:html:v2", "split:nonewlines", "preserve:true", "formality:none", "selectorPolicy:2",
    source
  ].join("\0"));
  const file = path.join(f.cacheDir, key + ".json");
  const entry = {
    schemaVersion: 2,
    hash: key,
    purpose: storedPurpose,
    page,
    sourceLang: "CS",
    targetLang: "EN-US",
    glossaryRevision: "none",
    glossaryId: null,
    deepl: { tagHandling: "html", tagHandlingVersion: "v2", splitSentences: "nonewlines", preserveFormatting: true },
    selectorPolicyRevision: 2,
    manual: false,
    locked: false,
    edited: false,
    sourceFragment: source,
    translatedFragment: translated,
    createdAt: "2026-12-11T00:00:00.000Z",
    ...flags
  };
  const bytes = JSON.stringify(entry, null, 2) + "\n";
  await writeFile(file, bytes);
  return { file, bytes };
}

function visibleLines(node) {
  const lines = [""];
  function walk(current) {
    if (current.type === "text") lines[lines.length - 1] += current.data;
    else if (current.name === "br") lines.push("");
    else for (const child of current.children ?? []) walk(child);
  }
  walk(node);
  return lines.map((line) => line.replace(/\s+/g, " ").trim());
}

test("unchanged builds reuse cache, insertion and typo touch one block, moving blocks and removing hr are free", async (t) => {
  const f = await fixture(t);
  const title = "<h1>Nadpis</h1>";
  const first = "<p>První věta.</p>";
  const second = "<p>Druhý odstavec.</p>";
  const third = "<p>Třetí odstavec.</p>";
  let body = title + first + "<hr>" + second;
  await f.page(body);
  const initial = success(await f.run({ EN_TRANSLATE: "missing" }));
  assert.equal(initial.sent.length, 3, initial.log);
  assert.ok(initial.requests.every(({ body: request }) => request.context?.includes("Nadpis")));
  const firstHtml = (await f.output())("article").html();
  assert.match(firstHtml, /First věta/);

  await f.page(body);
  assert.deepEqual(success(await f.run({ EN_TRANSLATE: "missing" })).trace, []);
  assert.equal((await f.output())("article").html(), firstHtml);

  body = title + first + third + "<hr>" + second;
  await f.page(body);
  sourceIncludes(success(await f.run({ EN_TRANSLATE: "missing" })).sent, "Třetí odstavec.");

  const revised = "<p>První veta.</p>";
  body = title + revised + third + "<hr>" + second;
  await f.page(body);
  sourceIncludes(success(await f.run({ EN_TRANSLATE: "missing" })).sent, "První veta.");

  await f.page(title + revised + third + second);
  assert.deepEqual(success(await f.run({ EN_TRANSLATE: "missing" })).trace, []);

  await f.page(title + second + revised + third);
  assert.deepEqual(success(await f.run({ EN_TRANSLATE: "missing" })).trace, []);
  const $ = await f.output();
  assert.deepEqual($("article p").map((_, el) => $(el).text()).get(),
    ["Second odstavec.", "First veta.", "Third odstavec."]);
  assert.equal($("article hr").length, 0);
});

test("glossary edits invalidate affected fragments without invalidating the rest of the article", async (t) => {
  const f = await fixture(t);
  const body = "<h1>Nadpis</h1><p>První skleněné srdce.</p><p>Druhý odstavec.</p>";
  await f.glossary("skleněné srdce\tglass heart\nvedlejší termín\tother term");
  await f.page(body);
  assert.equal(success(await f.run({ EN_TRANSLATE: "missing" })).sent.length, 3);
  await f.glossary("skleněné srdce\theart of glass\nvedlejší termín\talternative term");
  await f.page(body);
  sourceIncludes(success(await f.run({ EN_TRANSLATE: "missing" })).sent, "skleněné srdce");
});

test("line breaks stay under original inline ancestors and consecutive breaks produce an empty line", async (t) => {
  const f = await fixture(t);
  await f.page('<h1>Nadpis</h1><p id="email"><strong><a href="/files/test.pdf">' +
    'Předmět: První <em>věta</em><br class="hard"><br>Obsah: Druhý</a></strong> a <code>obsah()</code></p>');
  const run = success(await f.run({ EN_TRANSLATE: "missing" }));
  assert.ok(run.sent.some((source) => source.includes("Předmět: První") && source.includes("<em")));
  assert.ok(run.sent.some((source) => source.includes("Obsah: Druhý")));
  assert.ok(run.sent.every((source) => !/<br\b|obsah\(\)/i.test(source)));
  assert.ok(run.sent.every((source) => !(source.includes("Předmět") && source.includes("Obsah"))));
  const $ = await f.output();
  assert.deepEqual(visibleLines($("#email")[0]), ["Subject: First věta", "", "Content: Second a obsah()"]);
  assert.equal($("#email strong a").length, 1);
  assert.equal($("#email strong a").attr("href"), "/files/test.pdf");
  assert.equal($("#email strong a br").length, 2);
  assert.equal($("#email strong a br").first().attr("class"), "hard");
  assert.equal($("#email em").text(), "věta");
});

test("response cannot add a line break and rejected output is never cached", async (t) => {
  const f = await fixture(t);
  const body = "<h1>Nadpis</h1><p>Předmět: První<br>Obsah: Druhý</p>";
  await f.page(body);
  const invalid = await f.run({ EN_TRANSLATE: "missing", MOCK_ADD_BREAK: "1" });
  assert.equal(invalid.status, 1, invalid.log);
  await f.page(body);
  const repaired = success(await f.run({ EN_TRANSLATE: "missing" }));
  assert.ok(repaired.sent.some((source) => source.includes("Předmět: První")));
  assert.deepEqual(visibleLines((await f.output())("article p")[0]), ["Subject: First", "Content: Second"]);
});

test("inline links, protected bytes, media and structural attributes survive reuse in web and USB", async (t) => {
  const f = await fixture(t);
  const anchor = (href) => '<a href="' + href + '"><strong>Odkaz</strong></a>';
  const content = (href, code, id) => '<h1>Nadpis</h1><p id="' + id + '">První věta s ' +
    anchor(href) + ' a <code>' + code + '</code>.</p>' +
    '<figure><img src="/images/photo.png" alt="Původní alternativní text"><figcaption>Třetí odstavec</figcaption></figure>' +
    '<div translate="no"><p>Chráněný obsah</p></div><ul><li>Druhý obsah</li></ul>' +
    '<table><tbody><tr><th>Čtvrtý text</th><td>Odkaz v tabulce</td></tr></tbody></table>';
  const webAsset = path.join(f.cwd, "dist", "files", "test.html");
  await mkdir(path.dirname(webAsset), { recursive: true });
  const original = '<article data-i18n="translate"><p>Nevstupuje do překladů.</p></article>';
  await writeFile(webAsset, original);
  await f.page(content("/files/current.pdf", "TOKEN()", "original-id"));
  const web = success(await f.run({ EN_TRANSLATE: "missing" }));
  assert.ok(web.sent.some((source) => source.includes("První věta") && /<a\b/.test(source) && /<strong\b/.test(source)));
  assert.ok(web.sent.every((source) => !/TOKEN\(\)|Chráněný obsah|Nevstupuje do překladů|Původní alternativní text/.test(source)));
  assert.equal(await readFile(webAsset, "utf8"), original);
  const $web = await f.output();
  assert.equal($web("table td").text(), "Link v tabulce");
  assert.equal($web("figure img").attr("alt"), "Původní alternativní text");
  assert.equal($web("figure figcaption").text(), "Third odstavec");
  assert.equal($web("div[translate=no] p").text(), "Chráněný obsah");

  await f.page(content("/files/current.pdf", "NEW_TOKEN()", "changed-id"), { target: "usb" });
  const usb = success(await f.run({ EN_TRANSLATE: "missing", target: "usb" }));
  assert.deepEqual(usb.trace, []);
  const rewrite = spawnSync(process.execPath, [usbRewrite], {
    cwd: f.cwd, env: { ...process.env, DIST_DIR: "dist-usb" }, encoding: "utf8", timeout: 15_000
  });
  assert.equal(rewrite.status, 0, rewrite.stdout + rewrite.stderr);
  const $usb = await f.output({ target: "usb" });
  assert.equal($usb("#changed-id code").text(), "NEW_TOKEN()");
  assert.equal($usb("#changed-id a strong").text(), "Link");
  assert.equal($usb("#changed-id a").attr("href"), "../files/current.pdf");

  await f.page('<h1>Nadpis</h1><div><code>PRECEDING()</code></div>' +
    content("/files/changed.pdf", "LATER_TOKEN()", "changed-again").replace("<h1>Nadpis</h1>", ""));
  const linkEdit = success(await f.run({ EN_TRANSLATE: "missing" }));
  assert.ok(linkEdit.sent.length <= 1, JSON.stringify(linkEdit.sent));
  const $edited = await f.output();
  assert.equal($edited("#changed-again a").attr("href"), "/files/changed.pdf");
  assert.equal($edited("#changed-again code").text(), "LATER_TOKEN()");
});

test("manual, locked and edited entries survive refresh and prune", async (t) => {
  const f = await fixture(t);
  const body = "<h1>Nadpis</h1><p>První originál.</p><p>Druhý originál.</p><p>Třetí originál.</p>";
  await f.page(body);
  success(await f.run({ EN_TRANSLATE: "missing" }));
  const protectedEntries = [];
  for (const { file, data } of await f.cacheEntries()) {
    const marker = [
      { source: "První originál.", flag: "manual", value: "First edited by hand." },
      { source: "Druhý originál.", flag: "locked", value: "Second frozen version." },
      { source: "Třetí originál.", flag: "edited", value: "Third revised version." }
    ].find(({ source }) => data.sourceFragment.includes(source));
    if (!marker) continue;
    data[marker.flag] = true;
    data.translatedFragment = data.translatedFragment.replace(/(?:First|Second|Third) originál\./, marker.value);
    const bytes = JSON.stringify(data, null, 2);
    await writeFile(file, bytes);
    protectedEntries.push({ file, bytes, marker });
  }
  assert.equal(protectedEntries.length, 3);
  await f.page(body);
  const refresh = success(await f.run({ EN_TRANSLATE: "refresh" }));
  sourceIncludes(refresh.sent, "Nadpis");
  const $ = await f.output();
  assert.deepEqual($("article p").map((_, el) => $(el).text()).get(),
    ["First edited by hand.", "Second frozen version.", "Third revised version."]);

  await f.page("<h1>Nadpis</h1>");
  success(await f.run({ EN_STRICT: "1", EN_PRUNE_CACHE: "1" }));
  for (const { file, bytes } of protectedEntries) assert.equal(await readFile(file, "utf8"), bytes);
});

test("legacy cache migrates offline, preserving flags, existing files and text after a new paragraph", async (t) => {
  const f = await fixture(t);
  const source = '<h1>Nadpis</h1>\n<p>První <strong>věta</strong>.</p>\n<p>Druhý odstavec.</p>';
  const translated = '<h1>A hand-edited heading</h1>\n<p>My <strong>first sentence</strong>.</p>\n<p>My second paragraph.</p>';
  const legacy = await legacyCache(f, { source, translated, edited: true });
  await f.page(source);
  const migrate = success(await f.run({ EN_MIGRATE_CACHE: "1", EN_TRANSLATE: "missing" }));
  assert.deepEqual(migrate.trace, []);
  assert.equal((await f.output())("article").html(), source);
  assert.ok((await f.cacheEntries()).some(({ data }) =>
    data.purpose !== "html-region" && data.edited && data.translatedFragment.includes("first sentence")));
  const off = success(await f.run({ EN_STRICT: "1" }));
  assert.deepEqual(off.trace, []);
  assert.equal((await f.output())("article h1").text(), "A hand-edited heading");
  assert.equal((await f.output())("article p strong").text(), "first sentence");
  assert.equal(await readFile(legacy.file, "utf8"), legacy.bytes);
  const append = source + "\n<p>Třetí odstavec.</p>";
  await f.page(append);
  sourceIncludes(success(await f.run({ EN_TRANSLATE: "missing" })).sent, "Třetí odstavec.");
  assert.equal((await f.output())("article p").first().text(), "My first sentence.");
  assert.equal(await readFile(legacy.file, "utf8"), legacy.bytes);
});

test("Samsung legacy subject is repaired offline without moving the fixed boundary", async (t) => {
  const f = await fixture(t);
  const slug = "koncepty";
  const source = '<h1>Koncepty</h1><p>Datum: 10. prosince 2026<br>\n' +
    'Adresát: <a href="mailto:info@samsung.cz">info@samsung.cz</a><br>\n' +
    'Předmět: Oznámení o zavedení Všeobecných smluvních podmínek zákazníka<br>\nObsah:</p>';
  const old = '<h1>Concepts</h1><p>\nDate: December 10, 2026<br>\n\n' +
    'Recipient: <a href="mailto:info@samsung.cz">info@samsung.cz</a><br>\n' +
    'Subject: Notice Regarding the Implementation of the Customer’s<br>\n' +
    'General Terms and Conditions Content:</p>';
  const legacy = await legacyCache(f, { source, translated: old, slug });
  await f.page(source, { slug });
  assert.deepEqual(success(await f.run({ EN_STRICT: "1" })).trace, []);
  const $ = await f.output({ slug });
  assert.deepEqual(visibleLines($("article p")[0]), [
    "Date: December 10, 2026",
    "Recipient: info@samsung.cz",
    "Subject: Notice Regarding the Implementation of the Customer’s General Terms and Conditions",
    "Content:"
  ]);
  assert.equal($("article p a").attr("href"), "mailto:info@samsung.cz");
  assert.equal(await readFile(legacy.file, "utf8"), legacy.bytes);
});

test("ambiguous legacy translations fall back on the exact region and stay out of revised pages", async (t) => {
  const f = await fixture(t);
  const source = "<h1>Nadpis</h1><p>První text.</p><p>První text.</p><p>Třetí text.</p>";
  const translated = "<h1>Heading</h1><p>First line.</p><p>Context-specific line.</p><p>Third line.</p>";
  await legacyCache(f, { source, translated });
  await f.page(source);
  const fallback = success(await f.run({ EN_STRICT: "1" }));
  assert.deepEqual(fallback.trace, []);
  assert.match(fallback.log, /ambiguous/i);
  const $old = await f.output();
  assert.deepEqual($old("article p").map((_, el) => $old(el).text()).get(),
    ["First line.", "Context-specific line.", "Third line."]);

  await f.page(source.replace("<p>První text.</p>", "<p>První pozměněný text.</p>"));
  const changed = success(await f.run());
  assert.deepEqual(changed.trace, []);
  const $changed = await f.output();
  assert.equal($changed("article p").eq(0).text(), "První pozměněný text.");
  assert.equal($changed("article p").eq(1).text(), "První text.");
  assert.equal($changed('meta[name="robots"]').attr("content"), "noindex,follow");
});

test("incompatible legacy block structure is diagnosed without positional pairing", async (t) => {
  const f = await fixture(t);
  const source = "<h1>Nadpis</h1><p>První text.</p><p>Druhý text.</p><p>Třetí text.</p>";
  const translated = "<h1>Heading</h1><p>First line.</p><blockquote><p>Second line.</p></blockquote><p>Third line.</p>";
  await legacyCache(f, { source, translated });
  await f.page(source);
  const result = await f.run({ EN_STRICT: "1" });
  assert.equal(result.status, 1, result.log);
  assert.deepEqual(result.trace, []);
  assert.match(result.log, /incompatible.*structure/i);
  const $ = await f.output();
  assert.equal($("article blockquote").length, 0);
  assert.equal($("article p").eq(1).text(), "Druhý text.");
});

test("off and strict never request DeepL, report misses, and mark incomplete English output", async (t) => {
  const f = await fixture(t);
  const body = "<h1>Nadpis</h1><p>První veta.</p>";
  await f.page(body, { description: "První souhrn." });
  const strict = await f.run({ EN_STRICT: "1", EN_TRANSLATE: "missing" });
  assert.equal(strict.status, 1, strict.log);
  assert.deepEqual(strict.trace, []);
  assert.match(strict.log, /missing/i);

  await f.page(body, { description: "První souhrn." });
  const off = success(await f.run({ EN_REPORT_MISSES: "1" }));
  assert.deepEqual(off.trace, []);
  assert.match(off.log, /\/en\/fixture\//);
  assert.match(off.log, /[a-f0-9]{64}/i);
  const $off = await f.output();
  assert.equal($off("article p").text(), "První veta.");
  assert.equal($off('meta[name="robots"]').attr("content"), "noindex,follow");

  await f.page(body, { description: "První souhrn." });
  const missing = success(await f.run({ EN_TRANSLATE: "missing" }));
  assert.equal(missing.sent.length, 3);
  const $complete = await f.output();
  assert.equal($complete("title").text(), "Heading | Vojta Maur");
  assert.equal($complete('meta[name="description"]').attr("content"), "First souhrn.");
  assert.equal($complete('meta[name="robots"]').length, 0);
  await f.page(body, { description: "První souhrn." });
  assert.deepEqual(success(await f.run({ EN_STRICT: "1" })).trace, []);
});

test("prune dry-run retains unused fragments, actual fixture prune retains legacy and removes only unused fragments", async (t) => {
  const f = await fixture(t);
  const title = "<h1>Nadpis</h1>";
  await f.page(title + "<p>První.</p>");
  success(await f.run({ EN_TRANSLATE: "missing" }));
  const unused = (await f.cacheEntries()).find(({ data }) => data.sourceFragment.includes("První."));
  assert.ok(unused);
  const legacy = await legacyCache(f, {
    source: "<h1>Jiný článek</h1>", translated: "<h1>A different article</h1>", slug: "another"
  });
  await f.page(title);
  const dry = success(await f.run({ EN_PRUNE_CACHE: "dry-run", EN_TRANSLATE: "refresh" }));
  assert.deepEqual(dry.trace, []);
  assert.match(dry.log, /would delete/);
  assert.ok(existsSync(unused.file));

  await f.page(title);
  assert.deepEqual(success(await f.run({ EN_STRICT: "1", EN_PRUNE_CACHE: "1" })).trace, []);
  assert.ok(!existsSync(unused.file));
  assert.equal(await readFile(legacy.file, "utf8"), legacy.bytes);
});

test("dry-run estimates spend without writing HTML or hitting the API, budget blocks calls, JSONL uses billed counts", async (t) => {
  const f = await fixture(t);
  const body = "<h1>Nadpis</h1><p>První a druhé věty v článku.</p>";
  await f.page(body);
  const dry = success(await f.run({ EN_TRANSLATE: "missing", EN_DRY_RUN: "1", EN_REPORT_MISSES: "1" }));
  assert.deepEqual(dry.trace, []);
  assert.match(dry.log, /dry.run/i);
  assert.match(dry.log, /\/en\/fixture\//);
  assert.equal((await f.output())("article").html(), body);
  assert.equal((await f.cacheEntries()).length, 0);

  const blocked = await f.run({ EN_TRANSLATE: "missing", EN_MAX_BILLED_CHARACTERS: "1" });
  assert.equal(blocked.status, 1, blocked.log);
  assert.deepEqual(blocked.trace, []);
  assert.match(blocked.log, /budget/i);
  assert.equal((await f.cacheEntries()).length, 0);

  const actual = success(await f.run({ EN_TRANSLATE: "missing", EN_MAX_BILLED_CHARACTERS: "1000" }));
  const billed = actual.requests.reduce((sum, { body: request }) =>
    sum + request.text.reduce((count, _, index) => count + 7 + index, 0), 0);
  assert.ok(billed > 0);
  assert.match(actual.log, new RegExp("billed[^\\n]*\\b" + billed + "\\b", "i"));
  const history = await readFile(f.usageFile, "utf8");
  assert.ok(!history.includes("offline-test-auth-key"));
  const records = history.trim().split("\n").map(JSON.parse);
  const before = records.find((record) => record.type === "run" && record.totals.requests === 0);
  assert.equal(before.totals.cacheMisses, 2);
  assert.equal(before.totals.newCharactersEstimate, [..."NadpisPrvní a druhé věty v článku."].length);
  assert.equal(before.totals.billedCharacters, 0);
  const after = records.find((record) => record.type === "run" && record.totals.requests > 0);
  assert.equal(after.totals.billedCharacters, billed);
  assert.equal(after.totals.requests, actual.requests.length);
  assert.equal(after.pages["/en/fixture/"].billedCharacters, billed);
  const billedEvents = records.filter((record) => record.type === "translation-request");
  assert.equal(billedEvents.length, actual.requests.length);
  assert.equal(billedEvents.reduce((sum, record) => sum + record.billedCharacters, 0), billed);
  assert.ok(billedEvents.every((record) => record.route === "/en/fixture/"));
});

test("an API response without billed_characters fails with no estimated amount represented as billing", async (t) => {
  const f = await fixture(t);
  await f.page("<h1>Nadpis</h1><p>První veta.</p>");
  const run = await f.run({ EN_TRANSLATE: "missing", MOCK_OMIT_BILLING: "1" });
  assert.equal(run.status, 1, run.log);
  assert.match(run.log, /billed_characters/i);
  const records = (await readFile(f.usageFile, "utf8")).trim().split("\n").map(JSON.parse);
  const request = records.find((record) => record.type === "translation-request");
  assert.equal(request.billedCharacters, null);
  const summary = records.find((record) => record.type === "run");
  assert.equal(summary.totals.billedCharacters, 0);
  assert.equal(summary.totals.unknownBilledRequests, 1);
  assert.equal(summary.outcome, "failed");

  // A reporting failure must not make a subsequent build buy valid text again.
  assert.deepEqual(success(await f.run({ EN_TRANSLATE: "missing" })).trace, []);
});


test("cache writes fall back to rename when Windows exFAT rejects hard links", async (t) => {
  const f = await fixture(t);
  const body = "<h1>Nadpis</h1><p>První text.</p>";
  await f.page(body, { target: "usb" });
  const first = success(await f.run({ target: "usb", EN_TRANSLATE: "missing", MOCK_EXFAT: "1" }));
  assert.equal(first.requests.length, 1);
  assert.equal((await f.cacheEntries()).length, 2);
  assert.equal((await f.output({ target: "usb" }))("article p").text(), "First text.");
  await f.page(body, { target: "usb" });
  const repeat = success(await f.run({ target: "usb", EN_TRANSLATE: "missing", MOCK_EXFAT: "1" }));
  assert.deepEqual(repeat.trace, []);
});
