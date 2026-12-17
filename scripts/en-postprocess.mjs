import { appendFile, link, readdir, readFile, rename, writeFile, mkdir, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import * as cheerio from "cheerio";
import { i18nConfig } from "./i18n-config.mjs";
import { planFragments } from "./i18n-fragments.mjs";
import { createLegacyIndex } from "./i18n-migrate.mjs";

const DIST_DIR = process.env.DIST_DIR || "dist";
const requestedMode = process.env.EN_TRANSLATE || "off";
const enabled = (name) => ["1", "true"].includes(process.env[name]);
const STRICT = enabled("EN_STRICT");
const DRY_RUN = enabled("EN_DRY_RUN") || process.argv.includes("--dry-run");
const MIGRATE = enabled("EN_MIGRATE_CACHE") || process.argv.includes("--migrate-cache");
const REPORT_MISSES = enabled("EN_REPORT_MISSES") || process.argv.includes("--report-misses");
const CACHE_DIR = process.env.EN_CACHE_DIR || i18nConfig.cacheDir;
const USAGE_LOG = process.env.EN_USAGE_LOG || "translations/usage.jsonl";
const budgetSetting = process.env.EN_MAX_BILLED_CHARACTERS;
const BUDGET = budgetSetting === undefined ? Infinity : Number(budgetSetting);
if (budgetSetting !== undefined && (!/^\d+$/.test(budgetSetting) || !Number.isSafeInteger(BUDGET))) {
  throw new Error("EN_MAX_BILLED_CHARACTERS must be a non-negative integer.");
}
const AUTH_KEY = process.env.DEEPL_AUTH_KEY;
const DEEPL_API_BASE = AUTH_KEY?.endsWith(":fx")
  ? "https://api-free.deepl.com"
  : "https://api.deepl.com";
const DEEPL_API_URL = process.env.DEEPL_API_URL || `${DEEPL_API_BASE}/v2/translate`;
const DEEPL_GLOSSARY_API_URL =
  process.env.DEEPL_GLOSSARY_API_URL || `${DEEPL_API_BASE}/v3/glossaries`;

const PRUNE_CACHE = process.env.EN_PRUNE_CACHE === "1" || process.env.EN_PRUNE_CACHE === "true";
const PRUNE_DRY_RUN = process.env.EN_PRUNE_CACHE === "dry-run";
const MODE = STRICT || PRUNE_CACHE || PRUNE_DRY_RUN ? "off" : requestedMode;
const usedCacheHashes = new Set();
const runId = randomUUID();
const statsByPage = new Map();
let unknownBillUpperBound = 0;
let plannedUpperBound = null;
const glossaryRuntime = {
  enabled: false,
  entries: "",
  entryPairs: [],
  legacyPairs: [],
  revision: "none",
  glossaryId: null,
  readyPromise: null
};
let nextTranslationRequestAt = 0;

const VALID_MODES = new Set(["off", "missing", "refresh"]);
if (!VALID_MODES.has(requestedMode)) {
  throw new Error(`Invalid EN_TRANSLATE=${requestedMode}. Use off, missing, or refresh.`);
}

async function walkHtmlFiles(dir) {
  const files = [];
  if (!existsSync(dir)) return files;
  const staticFilesDir = path.resolve(dir, "files");

  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      // Downloadable assets must retain their original bytes for source-bundle checksums.
      if (entry.isDirectory() && path.resolve(full) === staticFilesDir) continue;
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.endsWith(".html")) files.push(full);
    }
  }

  await walk(dir);
  return files;
}

function normalizeRel(filePath) {
  return path.relative(DIST_DIR, filePath).split(path.sep).join("/");
}

function localeForFile(filePath) {
  const rel = normalizeRel(filePath);
  if (rel === "en.html" || rel === "en/index.html" || rel.startsWith("en/")) return "en";
  return "cs";
}

function routeForFile(filePath) {
  let rel = normalizeRel(filePath);
  rel = rel.replace(/(^|\/)index\.html$/, "$1");
  rel = rel.replace(/\.html$/, "");
  if (!rel.startsWith("/")) rel = `/${rel}`;
  if (!rel.endsWith("/")) rel += "/";
  return rel.replace(/\/\/+/, "/");
}

function sha256(input) {
  return createHash("sha256").update(input).digest("hex");
}

function normalizeMatchText(value) {
  return String(value || "")
    .normalize("NFC")
    .toLocaleLowerCase("cs")
    .replace(/\s+/g, " ")
    .trim();
}

function visibleHtml(html) {
  return cheerio.load(html, {}, false).root().text();
}

function glossaryRows(text, entryPairs = glossaryRuntime.entryPairs) {
  const matchText = normalizeMatchText(text);
  return entryPairs.filter(({ normalizedSource }) => matchText.includes(normalizedSource))
    .map(({ line }) => line);
}

function glossaryDigest(rows) {
  return rows.length > 0 ? sha256(rows.join("\n")) : "none";
}

function legacyGlossaryRevision(source, entryPairs = glossaryRuntime.entryPairs) {
  const $$ = cheerio.load(`<div id="__i18n_match_root__">${source}</div>`);
  return glossaryDigest(glossaryRows($$("#__i18n_match_root__").text(), entryPairs));
}

const verifiedGlossaries = new WeakMap();

function legacyPolicyMatches(entry, fragment) {
  if (
    entry.schemaVersion !== i18nConfig.hashSchemaVersion ||
    entry.selectorPolicyRevision !== i18nConfig.selectorPolicyRevision ||
    entry.sourceLang !== i18nConfig.sourceLang ||
    entry.targetLang !== i18nConfig.targetLang ||
    !["tagHandling", "tagHandlingVersion", "splitSentences", "preserveFormatting", "formality"]
      .every((key) => entry.deepl?.[key] === i18nConfig.deepl[key])
  ) return false;

  if (!fragment) return true;

  if (!verifiedGlossaries.has(entry)) {
    const known = entry.glossaryRevision === "none"
      ? [[]]
      : [glossaryRuntime.entryPairs, ...glossaryRuntime.legacyPairs].filter((pairs) =>
        legacyGlossaryRevision(entry.sourceFragment, pairs) === entry.glossaryRevision
      );
    verifiedGlossaries.set(entry, known);
  }
  const visible = visibleHtml(fragment.source);
  const current = glossaryDigest(glossaryRows(visible).sort());
  return verifiedGlossaries.get(entry).some((pairs) => {
    // Only the rows recorded by the old region hash are evidence of its glossary.
    return glossaryDigest(glossaryRows(visible, pairs).sort()) === current;
  });
}

function cacheKey({ routePath, purpose, sourceFragment, glossaryRevision, schema = i18nConfig.hashSchemaVersion }) {
  const cfg = i18nConfig;
  return sha256([
    `schema:${schema}`,
    `purpose:${purpose}`,
    `route:${routePath}`,
    `${cfg.sourceLang}->${cfg.targetLang}`,
    `glossary:${glossaryRevision}`,
    `tag:${cfg.deepl.tagHandling}:${cfg.deepl.tagHandlingVersion}`,
    `split:${cfg.deepl.splitSentences}`,
    `preserve:${cfg.deepl.preserveFormatting}`,
    `formality:${cfg.deepl.formality ?? "none"}`,
    `selectorPolicy:${cfg.selectorPolicyRevision}`,
    sourceFragment
  ].join("\0"));
}

async function readCache(hash) {
  const file = path.join(CACHE_DIR, `${hash}.json`);
  try {
    return await readCacheFile(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function readCacheFile(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function writeCache(hash, entry, { replace = false } = {}) {
  await mkdir(CACHE_DIR, { recursive: true });
  const file = path.join(CACHE_DIR, `${hash}.json`);
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(entry, null, 2)}\n`, { flag: "wx" });
  try {
    // Publish complete JSON and preserve a cache hit produced by another build.
    await link(temporary, file);
    return entry;
  } catch (error) {
    // Removable drives can support atomic rename without supporting hard links.
    if (!["EEXIST", "ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS"].includes(error.code)) throw error;
    const existing = await readCache(hash);
    if (existing && (!replace || isProtectedCacheEntry(existing))) return existing;
    await rename(temporary, file);
    return entry;
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

function isProtectedCacheEntry(entry) {
  return entry?.manual === true || entry?.locked === true || entry?.edited === true;
}

function applyLangBlocks($, locale) {
  $("[data-lang-only]").each((_, el) => {
    const only = String($(el).attr("data-lang-only") || "").toLowerCase();
    if (only === locale) $(el).replaceWith($(el).html() || "");
    else $(el).remove();
  });
}

function markNoIndex($) {
  const head = $("head");
  if (head.length === 0) return;

  const robots = head.find('meta[name="robots"]');
  if (robots.length > 0) robots.attr("content", "noindex,follow");
  else head.append('\n<meta name="robots" content="noindex,follow">\n');
}

function glossaryLanguage(language) {
  return String(language || "").split("-")[0].toLowerCase();
}

function normalizeGlossaryEntries(raw) {
  return String(raw || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => line.length > 0)
    .join("\n");
}

function validateGlossaryEntries(entries, sourceFile) {
  const seen = new Set();
  const lines = entries.split("\n");

  if (lines.length === 0 || !entries.trim()) {
    throw new Error(`DeepL glossary ${sourceFile} is empty.`);
  }

  for (const [index, line] of lines.entries()) {
    const firstTab = line.indexOf("\t");
    const lastTab = line.lastIndexOf("\t");
    const lineNumber = index + 1;

    if (firstTab <= 0 || firstTab !== lastTab || firstTab === line.length - 1) {
      throw new Error(
        `Invalid glossary row ${sourceFile}:${lineNumber}. Use exactly: Czech phrase<TAB>English phrase.`
      );
    }

    const source = line.slice(0, firstTab);
    const target = line.slice(firstTab + 1);

    if (source !== source.trim() || target !== target.trim()) {
      throw new Error(
        `Invalid leading/trailing whitespace in glossary row ${sourceFile}:${lineNumber}.`
      );
    }

    if (seen.has(source)) {
      throw new Error(`Duplicate glossary source phrase ${JSON.stringify(source)} in ${sourceFile}.`);
    }
    seen.add(source);
  }
}

function parseGlossaryPairs(entries) {
  return entries.split("\n").map((line) => ({
    line,
    normalizedSource: normalizeMatchText(line.slice(0, line.indexOf("\t")))
  }));
}

async function loadGlossarySource() {
  const config = i18nConfig.glossary;
  if (!config?.enabled) return;

  if (!existsSync(config.sourceFile)) {
    throw new Error(`DeepL glossary source file not found: ${config.sourceFile}`);
  }

  const entries = normalizeGlossaryEntries(await readFile(config.sourceFile, "utf8"));
  validateGlossaryEntries(entries, config.sourceFile);

  glossaryRuntime.enabled = true;
  glossaryRuntime.entries = entries;
  glossaryRuntime.entryPairs = parseGlossaryPairs(entries);
  // Freeze both TSV revisions used to produce the original schema-2 cache.
  // This enables scoped reuse even after the canonical glossary is edited.
  const snapshot = normalizeGlossaryEntries(await readFile(new URL(i18nConfig.glossary.legacySource, import.meta.url), "utf8"));
  const baseline = parseGlossaryPairs(snapshot);
  glossaryRuntime.legacyPairs = [baseline, baseline.slice(0, -1)];
  glossaryRuntime.revision = sha256(entries);
  console.log(
    `[i18n] Local glossary source loaded: ${glossaryRuntime.entryPairs.length} entr${glossaryRuntime.entryPairs.length === 1 ? "y" : "ies"}.`
  );
}

async function readGlossaryState() {
  const file = i18nConfig.glossary?.stateFile;
  if (!file || !existsSync(file)) return null;

  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read DeepL glossary state ${file}: ${error.message}`);
  }
}

async function writeGlossaryState(state) {
  const file = i18nConfig.glossary.stateFile;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

async function glossaryApiRequest(url, { method = "GET", json } = {}) {
  if (!AUTH_KEY) throw new Error("DEEPL_AUTH_KEY is not set.");

  return withRetry(async () => {
    const response = await fetch(url, {
      method,
      headers: {
        "authorization": `DeepL-Auth-Key ${AUTH_KEY}`,
        ...(json ? { "content-type": "application/json" } : {})
      },
      body: json ? JSON.stringify(json) : undefined
    });

    const raw = await response.text().catch(() => "");
    if (!response.ok) {
      const error = new Error(`DeepL glossary HTTP ${response.status}`);
      error.status = response.status;
      error.retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      throw error;
    }

    return raw ? JSON.parse(raw) : null;
  }, { label: `DeepL glossary ${method} ${new URL(url).pathname}` });
}

function glossaryHasPair(glossary, sourceLang, targetLang) {
  return Boolean(
    glossary?.dictionaries?.some(
      (dictionary) =>
        String(dictionary.source_lang).toLowerCase() === sourceLang &&
        String(dictionary.target_lang).toLowerCase() === targetLang
    )
  );
}

async function findGlossaryByName(name, sourceLang, targetLang) {
  const data = await glossaryApiRequest(DEEPL_GLOSSARY_API_URL);
  const matches = data?.glossaries?.filter((glossary) => glossary.name === name) || [];
  return (
    matches.find((glossary) => glossaryHasPair(glossary, sourceLang, targetLang)) ||
    matches[0] ||
    null
  );
}

async function getGlossaryById(glossaryId) {
  try {
    return await glossaryApiRequest(
      `${DEEPL_GLOSSARY_API_URL}/${encodeURIComponent(glossaryId)}`
    );
  } catch (error) {
    if (error?.status === 404) return null;
    throw error;
  }
}

async function getGlossaryEntries(glossaryId, sourceLang, targetLang) {
  const params = new URLSearchParams({
    source_lang: sourceLang,
    target_lang: targetLang
  });

  try {
    const data = await glossaryApiRequest(
      `${DEEPL_GLOSSARY_API_URL}/${encodeURIComponent(glossaryId)}/entries?${params}`
    );
    return normalizeGlossaryEntries(data?.dictionaries?.[0]?.entries || "");
  } catch (error) {
    if (error?.status === 404) return "";
    throw error;
  }
}

async function ensureGlossaryReady() {
  if (!glossaryRuntime.enabled) return null;
  if (glossaryRuntime.readyPromise) return glossaryRuntime.readyPromise;

  glossaryRuntime.readyPromise = (async () => {
    const config = i18nConfig.glossary;
    const sourceLang = glossaryLanguage(i18nConfig.sourceLang);
    const targetLang = glossaryLanguage(i18nConfig.targetLang);
    const state = await readGlossaryState();

    let glossary = state?.glossaryId
      ? await getGlossaryById(state.glossaryId)
      : null;

    if (!glossary) {
      glossary = await findGlossaryByName(config.name, sourceLang, targetLang);
    }

    let glossaryId = glossary?.glossary_id || null;

    if (!glossaryId) {
      const created = await glossaryApiRequest(DEEPL_GLOSSARY_API_URL, {
        method: "POST",
        json: {
          name: config.name,
          dictionaries: [
            {
              source_lang: sourceLang,
              target_lang: targetLang,
              entries: glossaryRuntime.entries,
              entries_format: "tsv"
            }
          ]
        }
      });

      glossaryId = created?.glossary_id;
      if (!glossaryId) throw new Error("DeepL created a glossary without returning glossary_id.");
      console.log(
        `[i18n] Remote DeepL glossary created from local TSV: ${config.name} (${glossaryId})`
      );
    } else {
      const remoteEntries = glossaryHasPair(glossary, sourceLang, targetLang)
        ? await getGlossaryEntries(glossaryId, sourceLang, targetLang)
        : "";
      const remoteRevision = remoteEntries ? sha256(remoteEntries) : "none";

      if (remoteRevision !== glossaryRuntime.revision) {
        await glossaryApiRequest(
          `${DEEPL_GLOSSARY_API_URL}/${encodeURIComponent(glossaryId)}/dictionaries`,
          {
            method: "PUT",
            json: {
              source_lang: sourceLang,
              target_lang: targetLang,
              entries: glossaryRuntime.entries,
              entries_format: "tsv"
            }
          }
        );
        console.log(`[i18n] DeepL glossary updated: ${config.name} (${glossaryId})`);
      }
    }

    glossaryRuntime.glossaryId = glossaryId;
    await writeGlossaryState({
      glossaryId,
      name: config.name,
      sourceLang,
      targetLang,
      sourceFile: config.sourceFile,
      revision: glossaryRuntime.revision
    });

    return glossaryId;
  })();

  return glossaryRuntime.readyPromise;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(value) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);

  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return 0;
}

async function waitForTranslationSlot() {
  const interval = Math.max(0, Number(i18nConfig.deepl.minRequestIntervalMs || 0));
  const waitMs = Math.max(0, nextTranslationRequestAt - Date.now());
  if (waitMs > 0) await sleep(waitMs);
  nextTranslationRequestAt = Date.now() + interval;
}

function requestBody(units, context, glossaryId) {
  const { deepl, sourceLang, targetLang } = i18nConfig;
  return JSON.stringify({
    text: units.map(({ source }) => source),
    source_lang: sourceLang,
    target_lang: targetLang,
    show_billed_characters: true,
    ...(context ? { context } : {}),
    ...(glossaryId ? { glossary_id: glossaryId } : {}),
    ...(units[0].html ? {
      tag_handling: deepl.tagHandling,
      tag_handling_version: deepl.tagHandlingVersion,
      split_sentences: deepl.splitSentences,
      preserve_formatting: deepl.preserveFormatting
    } : {}),
    ...(deepl.formality ? { formality: deepl.formality } : {})
  });
}

function batchesFor(page, units) {
  const batches = [];
  let batch = [];
  for (const unit of units) {
    if (Buffer.byteLength(unit.source, "utf8") > i18nConfig.maxFragmentBytes) {
      throw new Error(`EN fragment for ${page.routePath} (${unit.hash}) exceeds ${i18nConfig.maxFragmentBytes} UTF-8 bytes.`);
    }
    const candidate = [...batch, unit];
    // Leave room for the glossary ID while planning offline.
    if (batch.length > 0 && (
      batch[0].html !== unit.html || candidate.length > 50 ||
      Buffer.byteLength(requestBody(candidate, page.context, "x".repeat(128))) > 128 * 1024
    )) {
      batches.push(batch);
      batch = [];
    }
    if (!batch.length && Buffer.byteLength(requestBody([unit], page.context, "x".repeat(128))) > 128 * 1024) {
      throw new Error(`Encoded EN request for ${page.routePath} (${unit.hash}) exceeds the DeepL body limit.`);
    }
    batch.push(unit);
  }
  if (batch.length) batches.push(batch);
  return batches;
}

const codePoints = (text) => [...text].length;
const isBilledAmount = (value) => Number.isSafeInteger(value) && value >= 0;

async function usageEvent(event) {
  await mkdir(path.dirname(USAGE_LOG), { recursive: true });
  await appendFile(USAGE_LOG, `${JSON.stringify({
    timestamp: new Date().toISOString(), runId, ...event
  })}\n`, "utf8");
}

function budgetUsed() {
  let total = unknownBillUpperBound;
  for (const stats of statsByPage.values()) total += stats.billedCharacters;
  return total;
}

async function deeplRequest(units, page) {
  if (!AUTH_KEY) throw new Error("DEEPL_AUTH_KEY is not set.");

  const glossaryId = await ensureGlossaryReady();
  const body = requestBody(units, page.context, glossaryId);
  const route = page.routePath;
  const stats = statsByPage.get(route);
  const upperBound = units.reduce((sum, unit) => sum + codePoints(unit.source), 0);
  const estimatedCharacters = units.reduce((sum, unit) => sum + unit.characters, 0);
  const hashes = units.map(({ hash }) => hash);

  return withRetry(async () => {
    if (budgetUsed() + upperBound > BUDGET) {
      throw new Error(`EN character budget would be exceeded by the next request for ${route}.`);
    }

    await waitForTranslationSlot();
    const event = { type: "translation-request", route, hashes, estimatedCharacters };
    stats.requests += 1;
    let response;
    try {
      response = await fetch(DEEPL_API_URL, {
        method: "POST",
        headers: {
          "authorization": `DeepL-Auth-Key ${AUTH_KEY}`,
          "content-type": "application/json"
        },
        body
      });
    } catch {
      stats.unknownBilledRequests += 1;
      unknownBillUpperBound += upperBound;
      await usageEvent({ ...event, outcome: "transport-error", billedCharacters: null });
      throw new Error(`DeepL connection failed for ${route}; billing could not be verified.`);
    }

    if (!response.ok) {
      const unknown = response.status >= 500;
      if (unknown) {
        stats.unknownBilledRequests += 1;
        unknownBillUpperBound += upperBound;
      }
      await usageEvent({
        ...event, outcome: "http-error", status: response.status, billedCharacters: unknown ? null : 0
      });
      const error = new Error(`DeepL HTTP ${response.status} for ${route}`);
      error.status = response.status;
      error.retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      throw error;
    }

    const data = await response.json().catch(() => null);
    const translations = Array.isArray(data?.translations) ? data.translations : [];
    const amounts = translations.map((item) => item?.billed_characters);
    const completeAmounts = amounts.length === units.length && amounts.every(isBilledAmount);
    const total = completeAmounts ? amounts.reduce((sum, value) => sum + value, 0) : data?.billed_characters;
    const known = isBilledAmount(total) ? total : amounts.filter(isBilledAmount).reduce((sum, value) => sum + value, 0);
    stats.billedCharacters += known;
    if (!isBilledAmount(total)) {
      stats.unknownBilledRequests += 1;
      unknownBillUpperBound += Math.max(0, upperBound - known);
    }
    await usageEvent({
      ...event,
      outcome: translations.length === units.length ? "response" : "invalid-response",
      billedCharacters: isBilledAmount(total) ? total : null,
      ...(completeAmounts ? { billedCharactersByFragment: amounts } : {}),
      ...(!isBilledAmount(total) ? { knownBilledCharacters: known } : {})
    });

    if (translations.length !== units.length) {
      throw new Error(`DeepL returned ${translations.length} translations for ${units.length} fragments on ${route}.`);
    }
    return { translations, billingComplete: isBilledAmount(total) };
  }, { label: `DeepL translate ${route}` });
}

async function withRetry(fn, { label = "DeepL request" } = {}) {
  const attempts = Math.max(1, Number(i18nConfig.deepl.retryAttempts || 8));
  const baseDelayMs = Math.max(250, Number(i18nConfig.deepl.retryBaseDelayMs || 2000));
  const maxDelayMs = Math.max(baseDelayMs, Number(i18nConfig.deepl.retryMaxDelayMs || 60000));
  let lastError;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const status = error?.statusCode || error?.status || error?.code;
      const retryable = [429, 500, 502, 503, 504].includes(Number(status));
      if (!retryable || attempt === attempts - 1) break;

      const exponentialDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const delayMs = Math.max(error?.retryAfterMs || 0, exponentialDelay) + Math.floor(Math.random() * 500);
      console.warn(
        `[i18n] ${label} returned HTTP ${status}; retry ${attempt + 2}/${attempts} in ${Math.ceil(delayMs / 1000)}s.`
      );
      await sleep(delayMs);
    }
  }

  if (Number(lastError?.status) === 429) {
    lastError.message +=
      " DeepL is still rate-limiting requests. Re-run the same build; translations completed before the failure are already cached.";
  }
  throw lastError;
}

function emptyStats() {
  return {
    cacheHits: 0,
    cacheMisses: 0,
    cachedCharactersEstimate: 0,
    newCharactersEstimate: 0,
    requests: 0,
    billedCharacters: 0,
    unknownBilledRequests: 0,
    legacyHits: 0,
    legacyFallbacks: 0,
    migrationIssues: 0,
    migratedEntries: 0
  };
}

function excerpt(text, limit = 100) {
  return [...text.replace(/\s+/gu, " ").trim()].slice(0, limit).join("");
}

function describeUnit(routePath, unit) {
  unit.purpose = unit.html ? "html-fragment" : "meta-description";
  const schema = unit.html ? i18nConfig.fragmentSchemaVersion : i18nConfig.hashSchemaVersion;
  unit.glossaryRevision = unit.html
    ? glossaryDigest(glossaryRows(unit.visibleText).sort())
    : legacyGlossaryRevision(unit.source);
  unit.hash = cacheKey({
    routePath, purpose: unit.purpose, sourceFragment: unit.source,
    glossaryRevision: unit.glossaryRevision, schema
  });
  return unit;
}

async function currentEntry(unit) {
  const entry = await readCache(unit.hash);
  if (!entry) return null;
  if (typeof entry.translatedFragment !== "string" || !entry.translatedFragment.trim()) {
    throw new Error(`Invalid translation cache entry ${unit.hash}.`);
  }
  unit.validate?.(entry.translatedFragment);
  return entry;
}

function cacheEntry(page, unit, text, legacy = null) {
  return {
    schemaVersion: unit.html ? i18nConfig.fragmentSchemaVersion : i18nConfig.hashSchemaVersion,
    hash: unit.hash,
    purpose: unit.purpose,
    page: page.routePath,
    sourceLang: i18nConfig.sourceLang,
    targetLang: i18nConfig.targetLang,
    glossaryRevision: unit.glossaryRevision,
    glossaryId: legacy ? legacy.glossaryId ?? null : glossaryRuntime.glossaryId,
    deepl: i18nConfig.deepl,
    selectorPolicyRevision: i18nConfig.selectorPolicyRevision,
    manual: legacy?.manual === true,
    locked: legacy?.locked === true,
    edited: legacy?.edited === true,
    editedAt: legacy?.editedAt ?? null,
    editedBy: legacy?.editedBy ?? null,
    ...(legacy ? { migratedFrom: legacy.hash } : {}),
    sourceFragment: unit.source,
    translatedFragment: text,
    createdAt: legacy?.createdAt || new Date().toISOString()
  };
}

let legacyIndex;
async function getLegacyIndex() {
  legacyIndex ??= createLegacyIndex(CACHE_DIR, {
    legacyHash: (routePath, sourceFragment) => cacheKey({
      routePath, purpose: "html-region", sourceFragment,
      glossaryRevision: legacyGlossaryRevision(sourceFragment)
    }),
    legacyPolicyMatches,
    isProtectedCacheEntry,
    protectSelector: i18nConfig.protectSelector
  });
  return legacyIndex;
}

async function planPage(filePath) {
  const routePath = routeForFile(filePath);
  const $ = cheerio.load(await readFile(filePath, "utf8"));
  applyLangBlocks($, "en");
  const groups = [];
  const page = { $, filePath, routePath, groups, jobs: new Map() };
  const roots = $(i18nConfig.translateSelector).toArray()
    .filter((root) => !$(root).parents(i18nConfig.translateSelector).length);
  if (roots.length === 0) return page;
  const stats = emptyStats();
  statsByPage.set(routePath, stats);

  const context = [$("h1").first().text().trim() || $("title").first().text().trim()];
  for (const root of roots) {
    const units = planFragments($, root, i18nConfig.protectSelector)
      .map((unit) => describeUnit(routePath, Object.assign(unit, { html: true })));
    if (!units.length) continue;
    // Context is read from the Czech DOM before anything is translated.
    const headings = units.filter((unit) => /^h[2-4]$/.test(unit.blockTag));
    context.push(...headings.slice(0, 3).map((unit) => unit.visibleText));
    context.push(...units.filter((unit) => unit.characters > 60).slice(0, 3)
      .map((unit) => excerpt(unit.visibleText, 440)));

    const index = await getLegacyIndex();
    const legacy = await index.plan({ $, root, routePath, fragments: units });
    stats.migrationIssues += legacy.issues.length;
    for (const issue of legacy.issues) console.warn(`[i18n] migration ${routePath}: ${issue}`);
    for (const unit of units) {
      unit.current = await currentEntry(unit);
      selectCachedText(unit, legacy.candidates.get(unit));
    }
    const fallbackAllowed = MODE !== "refresh" || MIGRATE || isProtectedCacheEntry(legacy.fallback?.entry);
    const fallback = fallbackAllowed && units.some((unit) => unit.text === undefined) &&
      units.every((unit) => !unit.current) ? legacy.fallback : null;
    if (fallback) {
      console.warn(`[i18n] migration ${routePath}: using legacy region ${fallback.entry.hash} as a fallback.`);
      usedCacheHashes.add(fallback.entry.hash);
      stats.legacyFallbacks += 1;
    }
    groups.push({ units, fallback });
  }

  page.context = context.filter(Boolean).join("\n\n").slice(0, 2400);
  const meta = $('meta[name="description"]').first();
  const description = meta.attr("content") || "";
  if (description.trim()) {
    const unit = describeUnit(routePath, {
      source: description, characters: codePoints(description), html: false,
      apply: (text) => meta.attr("content", text)
    });
    unit.current = await currentEntry(unit);
    selectCachedText(unit);
    groups.push({ units: [unit] });
  }

  for (const { units, fallback } of groups) {
    for (const unit of units) {
      if (fallback || unit.text !== undefined) {
        stats.cacheHits += 1;
        stats.cachedCharactersEstimate += unit.characters;
        if (fallback || unit.legacy) stats.legacyHits += 1;
      } else {
        stats.cacheMisses += 1;
        if (!page.jobs.has(unit.hash)) {
          page.jobs.set(unit.hash, unit);
          stats.newCharactersEstimate += unit.characters;
          if (REPORT_MISSES) {
            console.log(`[i18n] miss ${routePath} ${unit.purpose} ${unit.hash} (~${unit.characters} chars): ${excerpt(unit.visibleText ?? unit.source)}`);
          }
        }
      }
    }
  }
  return page;
}

function selectCachedText(unit, candidate) {
  const refresh = MODE === "refresh" && !MIGRATE;
  const protectedCandidate = isProtectedCacheEntry(candidate?.entry);
  const protectedCurrent = isProtectedCacheEntry(unit.current);
  if (unit.current && (protectedCurrent || (!refresh && !protectedCandidate))) {
    unit.text = unit.current.translatedFragment;
    usedCacheHashes.add(unit.hash);
  } else if (candidate && (!refresh || protectedCandidate)) {
    unit.validate?.(candidate.text);
    unit.text = candidate.text;
    unit.legacy = candidate.entry;
    usedCacheHashes.add(candidate.entry.hash);
    if (unit.current) usedCacheHashes.add(unit.hash);
  }
}

async function materializeMigration(pages) {
  for (const page of pages) {
    const entries = new Map();
    const conflicts = new Set();
    for (const { units, fallback } of page.groups) {
      if (fallback) continue;
      for (const unit of units) {
        if (!unit.legacy) continue;
        const previous = entries.get(unit.hash);
        if (previous && previous.text !== unit.text) conflicts.add(unit.hash);
        if (!previous || isProtectedCacheEntry(unit.legacy)) entries.set(unit.hash, unit);
      }
    }
    const stats = statsByPage.get(page.routePath);
    for (const [hash, unit] of entries) {
      if (conflicts.has(hash)) {
        stats.migrationIssues += 1;
        console.warn(`[i18n] migration ${page.routePath}: conflicting legacy translations for ${hash}; kept per occurrence.`);
      } else if (!unit.current) {
        await writeCache(hash, cacheEntry(page, unit, unit.text, unit.legacy));
        stats.migratedEntries += 1;
      }
    }
  }
}

async function translatePage(page, batches) {
  const results = new Map();
  for (const batch of batches) {
    const { translations, billingComplete } = await deeplRequest(batch, page);
    const errors = [];
    for (const [index, unit] of batch.entries()) {
      try {
        const text = translations[index]?.text;
        if (typeof text !== "string" || !text.trim()) throw new Error("empty translation");
        unit.validate?.(text);
        const entry = await writeCache(unit.hash, cacheEntry(page, unit, text), { replace: MODE === "refresh" });
        unit.validate?.(entry.translatedFragment);
        results.set(unit.hash, entry.translatedFragment);
        usedCacheHashes.add(unit.hash);
      } catch (error) {
        errors.push(`${unit.hash}: ${error.message}`);
      }
    }
    if (!billingComplete) errors.push("DeepL response did not contain complete billed_characters");
    if (errors.length) throw new Error(`Translation batch for ${page.routePath}: ${errors.join("; ")}`);
  }
  return results;
}

async function writePage(page, results) {
  const { $ } = page;
  let incomplete = false;
  for (const { units, fallback } of page.groups) {
    if (fallback) {
      fallback.apply();
      continue;
    }
    for (const unit of units) {
      const text = unit.text ?? results.get(unit.hash);
      if (text === undefined) incomplete = true;
      else unit.apply(text);
    }
  }

  if (page.groups.length > 0) {
    $(i18nConfig.translateSelector).find(i18nConfig.protectSelector)
      .addClass("notranslate").attr("translate", "no");
    const translatedH1 = $("h1").first().text().trim();
    const rawTitle = $("title").first().text().trim();
    if (translatedH1 && rawTitle) {
      $("title").first().text(rawTitle.includes("|") ? `${translatedH1} | Vojta Maur` : translatedH1);
    }
  }
  if (incomplete) markNoIndex($);
  await writeFile(page.filePath, $.html(), "utf8");
}

async function pruneUnusedCache() {
  if (!PRUNE_CACHE && !PRUNE_DRY_RUN) {
    return {
      kept: 0,
      deleted: 0,
      wouldDelete: 0,
      lockedKept: 0,
      invalidKept: 0
    };
  }

  if (!existsSync(CACHE_DIR)) {
    return {
      kept: 0,
      deleted: 0,
      wouldDelete: 0,
      lockedKept: 0,
      invalidKept: 0
    };
  }

  const entries = await readdir(CACHE_DIR, { withFileTypes: true });
  let kept = 0;
  let deleted = 0;
  let wouldDelete = 0;
  let lockedKept = 0;
  let invalidKept = 0;
  let legacyKept = 0;

  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;

    const hash = entry.name.replace(/\.json$/, "");
    const file = path.join(CACHE_DIR, entry.name);

    if (usedCacheHashes.has(hash)) {
      kept += 1;
      continue;
    }

    let cacheEntry;
    try {
      cacheEntry = await readCacheFile(file);
    } catch (error) {
      invalidKept += 1;
      console.warn(`[i18n] prune: keeping unreadable cache file ${file}: ${error.message}`);
      continue;
    }

    if (isProtectedCacheEntry(cacheEntry)) {
      lockedKept += 1;
      console.log(`[i18n] prune: keeping protected cache file ${file}`);
      continue;
    }

    if (cacheEntry?.schemaVersion === i18nConfig.hashSchemaVersion && cacheEntry?.purpose === "html-region") {
      legacyKept += 1;
      continue;
    }

    if (PRUNE_DRY_RUN) {
      wouldDelete += 1;
      console.log(`[i18n] prune dry-run: would delete ${file}`);
    } else {
      await unlink(file);
      deleted += 1;
      console.log(`[i18n] prune: deleted ${file}`);
    }
  }

  return {
    kept,
    deleted,
    wouldDelete,
    lockedKept,
    invalidKept,
    legacyKept
  };
}

function summarizeStats() {
  const totals = emptyStats();
  const pages = Object.fromEntries(statsByPage);
  for (const stats of statsByPage.values()) {
    for (const name of Object.keys(totals)) totals[name] += stats[name];
  }
  const eligible = totals.cacheHits + totals.cacheMisses;
  totals.cacheHitRate = eligible > 0 ? totals.cacheHits / eligible : null;
  return { totals, pages };
}

function statsLine(stats) {
  const cacheLookups = stats.cacheHits + stats.cacheMisses;
  const hitRate = cacheLookups ? (100 * stats.cacheHits / cacheLookups).toFixed(2) + "%" : "n/a";
  return `cache-hits=${stats.cacheHits}, cache-misses=${stats.cacheMisses}, cache-hit-rate=${hitRate}, requests=${stats.requests}, cached-characters-estimate=${stats.cachedCharactersEstimate}, new-characters-estimate=${stats.newCharactersEstimate}, billed-characters=${stats.billedCharacters}, unknown-billed-requests=${stats.unknownBilledRequests}, legacy-hits=${stats.legacyHits}, legacy-fallbacks=${stats.legacyFallbacks}, migration-issues=${stats.migrationIssues}, migrated-entries=${stats.migratedEntries}`;
}

async function main() {
  await loadGlossarySource();
  const files = await walkHtmlFiles(DIST_DIR);
  const pages = [];
  const csFiles = [];
  for (const file of files) {
    if (localeForFile(file) === "en") pages.push(await planPage(file));
    else csFiles.push(file);
  }
  if (files.length === 0) {
    console.log(`[i18n] No HTML files found in ${DIST_DIR}.`);
    return;
  }

  plannedUpperBound = pages.reduce((sum, page) =>
    sum + [...page.jobs.values()].reduce((pageSum, unit) => pageSum + codePoints(unit.source), 0), 0);
  if (DRY_RUN) return;
  if (MIGRATE) {
    await materializeMigration(pages);
    return;
  }

  const allowNetwork = MODE !== "off";
  const firstMissing = pages.find((page) => page.jobs.size > 0);
  if (!allowNetwork && firstMissing && (STRICT || PRUNE_CACHE || PRUNE_DRY_RUN)) {
    const unit = firstMissing.jobs.values().next().value;
    throw new Error(`Missing EN translation cache for ${firstMissing.routePath} (${unit.purpose}, ${unit.hash}). Run an i18n dry run before creating translations.`);
  }

  const plannedBatches = allowNetwork ? pages.map((page) => batchesFor(page, [...page.jobs.values()])) : [];
  if (allowNetwork && plannedUpperBound > BUDGET) {
    throw new Error(`EN character budget would be exceeded: planned upper bound ${plannedUpperBound}, budget ${BUDGET}. No translation requests were sent.`);
  }
  if (allowNetwork && firstMissing) {
    await mkdir(path.dirname(USAGE_LOG), { recursive: true });
    await appendFile(USAGE_LOG, "", "utf8");
  }

  for (const [index, page] of pages.entries()) {
    const results = allowNetwork ? await translatePage(page, plannedBatches[index]) : new Map();
    await writePage(page, results);
  }
  for (const file of csFiles) {
    const $ = cheerio.load(await readFile(file, "utf8"));
    applyLangBlocks($, "cs");
    await writeFile(file, $.html(), "utf8");
  }

  if (PRUNE_CACHE || PRUNE_DRY_RUN) {
    const result = await pruneUnusedCache();
    console.log(`[i18n] cache-kept=${result.kept}, cache-deleted=${result.deleted}, cache-would-delete=${result.wouldDelete}, cache-locked-kept=${result.lockedKept}, cache-invalid-kept=${result.invalidKept}, cache-legacy-kept=${result.legacyKept ?? 0}`);
  }
  if (!allowNetwork && firstMissing) {
    console.warn("[i18n] English pages with missing cache contain source-language fragments and are marked noindex.");
  }
}

let failure;
try {
  await main();
} catch (error) {
  failure = error;
}
const { totals, pages } = summarizeStats();
for (const [route, stats] of Object.entries(pages)) console.log(`[i18n] ${route}: ${statsLine(stats)}`);
console.log(`[i18n] mode=${MODE}, strict=${STRICT}, dry-run=${DRY_RUN}, migrate-cache=${MIGRATE}, ${statsLine(totals)}`);
try {
  await usageEvent({ type: "run", mode: MODE, strict: STRICT, dryRun: DRY_RUN, migrateCache: MIGRATE,
    buildTarget: process.env.BUILD_TARGET === "usb" ? "usb" : "web",
    outcome: failure ? "failed" : "ok",
    budget: Number.isFinite(BUDGET) ? BUDGET : null, plannedUpperBound, totals, pages });
} catch (error) {
  failure ??= error;
}
if (failure) {
  const message = failure.message || String(failure);
  console.error("[i18n] Postprocess failed:");
  console.error(AUTH_KEY ? message.replaceAll(AUTH_KEY, "[redacted]") : message);
  process.exitCode = 1;
}
