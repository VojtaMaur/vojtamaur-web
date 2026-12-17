import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import * as cheerio from "cheerio";
import { planFragments } from "./i18n-fragments.mjs";

const LEGACY_PLACEHOLDER = "[data-i18n-protected]";
const BLOCKS = new Set((
  "address article aside blockquote caption dd details dialog div dl dt fieldset figcaption figure footer form " +
  "h1 h2 h3 h4 h5 h6 header hgroup hr li main menu nav ol p section summary table tbody td tfoot th thead tr ul"
).split(" "));
const MEDIA_AND_LINKS = "a[href], audio, img, picture, source, track, video, object, embed, " + LEGACY_PLACEHOLDER;

function loadRegion(html) {
  const $ = cheerio.load('<div id="__i18n_root__">' + html + "</div>", { decodeEntities: false });
  return { $, root: $("#__i18n_root__").get(0) };
}

// Keep the v2 parser, protection selector and region-wide numbering for lookup only.
export function prepareLegacyRegion(html, protectSelector) {
  const { $, root } = loadRegion(html);
  const protectedFragments = [];
  $(protectSelector, root).each((_, node) => {
    const classes = ($(node).attr("class") || "").split(/\s+/).filter(Boolean);
    if (!classes.includes("notranslate")) classes.push("notranslate");
    $(node).attr("class", classes.join(" "));
    $(node).attr("translate", "no");
  });
  $(protectSelector, root).each((index, node) => {
    const id = `p${index}`;
    protectedFragments.push({ id, html: $.html(node) });
    $(node).replaceWith(`<span data-i18n-protected="${id}" translate="no" class="notranslate"></span>`);
  });
  return { sourceFragment: $(root).html() || "", protectedFragments };
}

function attrs(node) {
  return Object.entries(node.attribs || {}).sort(([first], [second]) => first.localeCompare(second));
}

function blockStructure(node) {
  const children = (node.children || []).flatMap(blockStructure);
  return BLOCKS.has(node.name) ? [[node.name, attrs(node), children]] : children;
}

function inlineStructure(nodes) {
  return nodes.filter((node) => node.name)
    .map((node) => [node.name, attrs(node), inlineStructure(node.children || [])]);
}

function lineEvidence(fragment) {
  const $ = cheerio.load(fragment.inputHtml, {}, false);
  return {
    shape: JSON.stringify(inlineStructure($.root().contents().toArray())),
    characters: Array.from($.root().text().trim().replace(/\s+/g, " ")).length
  };
}

// These exact legacy outputs moved text across a hard break or damaged markup. Repair the known
// source/target pairs before alignment, without rewriting the archived entries.
function repairLegacyMarkup(page, source, translation) {
  if (page === "/en/koncepty/" &&
    /Předmět: Oznámení o zavedení Všeobecných smluvních podmínek zákazníka<br\s*\/?>\s*Obsah:/u.test(source)) {
    return translation.replace(
      /(Subject: Notice Regarding the Implementation of the Customer[’']s)<br\s*\/?>\s*General Terms and Conditions Content:/u,
      "$1 General Terms and Conditions<br>\nContent:"
    );
  }
  if (page === "/en/zaznamy-rostlin/" && source.includes("<strong>Interpretace výsledků</strong><br>")) {
    return translation.replace(
      /<strong>Interpretation of<\/strong><br>\s*<strong>Results<\/strong>/u,
      "<strong>Interpretation of Results</strong><br>"
    );
  }
  if (page === "/en/recamanova-posloupnost-zelvi-grafice/" &&
    source.includes("<strong>Co je to želví grafika?</strong><br>")) {
    return translation.replace(
      /(<strong>What is turtle graphics\?<\/strong><br>\s*Turtle graphics is) <strong>a form of<\/strong>\s+vector graphics/u,
      "$1 a form of vector graphics"
    );
  }
  if (page === "/en/metawebovy-clanek/" &&
    source.includes('href="/integrity.json">integrity.json</a> — strojově čitelný informativní popis integrity buildu<br>')) {
    return translation
      .replace(/(checksums for the build)<br>\s*files(\s*<a href="\/SHA256SUMS\.txt\.asc">)/u, "$1 files<br>$2")
      .replace(/(cumulative history of previous signed)\s+<a href="\/integrity\.json">integrity<\/a>\s+builds<br>\s*<a href="\/integrity\.json">\.json<\/a>/u,
        '$1 builds<br><a href="/integrity.json">integrity.json</a>')
      .replace(/((?:description of|information about) the build’s)<br>\s*integrity(\s*<a href="\/SIGNING_STATUS\.txt">)/u, "$1 integrity<br>$2");
  }
  if (page === "/en/genom-theodorove-spirale/" &&
    source.includes('href="https://en.wikipedia.org/wiki/Spiral_of_Theodorus">Theodorovy spirály</a>')) {
    return translation.replace(
      /<a href="https:\/\/en\.wikipedia\.org\/wiki\/Spiral_of_Theodorus">a<\/a>(\s+continuous 2D\s+<a href="https:\/\/en\.wikipedia\.org\/wiki\/Spiral_of_Theodorus">)/u,
      "a$1"
    );
  }
  if (page === "/en/lychreluv-fraktal/") {
    if (source.includes('href="https://cs.wikipedia.org/wiki/Matice">matici</a>')) {
      translation = translation.replace(
        /<a href="https:\/\/cs\.wikipedia\.org\/wiki\/Matice">a<\/a>(\s+10x10\s+<a href="https:\/\/cs\.wikipedia\.org\/wiki\/Matice">matrix<\/a>)/u,
        "a$1"
      );
    }
    if (source.includes("Proveďe se operace (<strong>x</strong>+<strong>y</strong>)")) {
      translation = translation.replace(
        /(Perform the operation \()<strong>x\+y<\/strong>(\)\s+<a href="https:\/\/cs\.wikipedia\.org\/wiki\/Zbytek_po_d%C4%9Blen%C3%AD">mod<\/a>\s+<strong>x<\/strong>)/u,
        "$1<strong>x</strong>+<strong>y</strong>$2"
      );
    }
    if (source.includes("Provede se operace (<strong>x</strong>+<strong>y</strong>) mod <strong>x</strong>+<strong>x</strong>")) {
      translation = translation.replace(
        /Perform the operation \(<strong>x\+y<\/strong>\) mod <strong>x<\/strong>\+x/u,
        "Perform the operation (<strong>x</strong>+<strong>y</strong>) mod <strong>x</strong>+<strong>x</strong>"
      );
    }
  }
  return translation;
}

function signatures($, root, selector) {
  return $(selector, root).toArray().map((node) => JSON.stringify([node.name, attrs(node)])).sort();
}

function sameStructure(source, target) {
  return JSON.stringify(blockStructure(source.root)) === JSON.stringify(blockStructure(target.root));
}

function accepts(fragment, translated) {
  try {
    fragment.validate(translated);
    return true;
  } catch {
    return false;
  }
}

function alignEntry(entry, protectSelector, isProtected) {
  const source = loadRegion(entry.sourceFragment);
  // User-curated HTML is authoritative. The exact repairs apply to original DeepL output.
  const translated = isProtected && entry.page !== "/en/koncepty/" ? entry.translatedFragment
    : repairLegacyMarkup(entry.page, entry.sourceFragment, entry.translatedFragment);
  const target = loadRegion(translated);
  const originalBreaks = source.$("br", source.root).length;
  const englishBreaks = target.$("br", target.root).length;
  const sourceProtected = signatures(source.$, source.root, LEGACY_PLACEHOLDER);
  const targetProtected = signatures(target.$, target.root, LEGACY_PLACEHOLDER);
  const protectedWhole = isProtected && originalBreaks === 0 && englishBreaks === 0 &&
    JSON.stringify(sourceProtected) === JSON.stringify(targetProtected);
  if (!sameStructure(source, target)) {
    return {
      pairs: new Map(), unresolved: new Set(), issue: "incompatible block structure",
      ...(protectedWhole && { translated })
    };
  }

  const selector = `${protectSelector},${LEGACY_PLACEHOLDER}`;
  const original = planFragments(source.$, source.root, selector);
  const english = planFragments(target.$, target.root, selector);
  const pairs = new Map();
  const unresolved = new Set();
  const ambiguities = new Set();
  const unsafeGroups = new Set();
  const accepted = new Map();
  let hardBreaksSafe = originalBreaks === englishBreaks;
  let layoutSafe = original.length === english.length;

  const targetBySlot = new Map(english.map((item) => [JSON.stringify([item.slot, item.line]), item]));
  for (const fragment of original) {
    const counterpart = targetBySlot.get(JSON.stringify([fragment.slot, fragment.line]));
    const sourceEvidence = lineEvidence(fragment);
    const targetEvidence = counterpart && lineEvidence(counterpart);
    const matchesLayout = counterpart && fragment.lineCount === counterpart.lineCount;
    const plausibleLine = fragment.lineCount === 1 || (targetEvidence &&
      (Math.max(sourceEvidence.characters, targetEvidence.characters) + 2) /
      (Math.min(sourceEvidence.characters, targetEvidence.characters) + 2) <= 2.4);
    const matchesAnchors = targetEvidence && sourceEvidence.shape === targetEvidence.shape;

    if (!matchesLayout) layoutSafe = false;
    if (!matchesLayout || !plausibleLine || !matchesAnchors || !accepts(fragment, counterpart.source)) {
      if (fragment.lineCount > 1) unsafeGroups.add(fragment.group);
      unresolved.add(fragment.source);
    } else {
      accepted.set(fragment, counterpart.source);
    }
  }
  if (unsafeGroups.size) hardBreaksSafe = false;

  const occurrences = original.map((fragment) => {
    if (unsafeGroups.has(fragment.group)) {
      unresolved.add(fragment.source);
      accepted.delete(fragment);
    }
    const text = accepted.get(fragment);
    if (text !== undefined) {
      const prior = pairs.get(fragment.source);
      if (prior !== undefined && prior !== text) ambiguities.add(fragment.source);
      else pairs.set(fragment.source, text);
    }
    return { source: fragment.source, blockTag: fragment.blockTag, line: fragment.line, lineCount: fragment.lineCount, text };
  });
  for (const key of ambiguities) unresolved.add(key);
  for (const key of unresolved) pairs.delete(key);

  // An exact whole-region fallback may still be safe when fragment reuse is ambiguous,
  // for example when repeated Czech labels had different contextual translations.
  const sourceAssets = signatures(source.$, source.root, MEDIA_AND_LINKS);
  const targetAssets = signatures(target.$, target.root, MEDIA_AND_LINKS);
  const assetsSafe = JSON.stringify(sourceAssets) === JSON.stringify(targetAssets);
  const safeWholeRegion = protectedWhole || (layoutSafe && hardBreaksSafe && assetsSafe);
  return {
    pairs, unresolved, occurrences, ambiguities,
    ...(safeWholeRegion && { translated }),
    ...(!hardBreaksSafe && { issue: "unverified legacy hard line breaks" }),
    ...(hardBreaksSafe && !layoutSafe && { issue: "incompatible rendered text slots" })
  };
}

function pageFallback($, root, translated, protectedFragments, entry) {
  const parsed = loadRegion(translated);
  for (const item of protectedFragments) {
    parsed.$(`[data-i18n-protected="${item.id}"]`, parsed.root).replaceWith(item.html);
  }
  const text = parsed.$(parsed.root).html() || "";
  return { text, entry, apply: () => $(root).html(text) };
}

export async function createLegacyIndex(cacheDir, { legacyHash, legacyPolicyMatches, isProtectedCacheEntry, protectSelector }) {
  const byPage = new Map();
  let files;
  try {
    files = await readdir(cacheDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    files = [];
  }
  for (const file of files) {
    if (!file.isFile() || !/^[a-f0-9]{64}\.json$/.test(file.name)) continue;
    let entry;
    try {
      entry = JSON.parse(await readFile(path.join(cacheDir, file.name), "utf8"));
    } catch (error) {
      console.warn(`[i18n] migration: unable to read ${file.name} (${error.code || error.name})`);
      continue;
    }
    if (entry?.purpose !== "html-region" || entry.hash !== file.name.slice(0, -5) ||
      typeof entry.page !== "string" || typeof entry.sourceFragment !== "string" ||
      typeof entry.translatedFragment !== "string" || !entry.translatedFragment.trim()) continue;
    if (!byPage.has(entry.page)) byPage.set(entry.page, []);
    byPage.get(entry.page).push(entry);
  }
  for (const entries of byPage.values()) {
    entries.sort((first, second) => String(second.createdAt).localeCompare(String(first.createdAt)) ||
      first.hash.localeCompare(second.hash));
  }

  const alignments = new Map();
  return {
    async plan({ $, root, routePath, fragments }) {
      const candidates = new Map();
      const issues = [];
      const entries = byPage.get(routePath);
      if (!entries || fragments.length === 0) return { candidates, issues };

      const { sourceFragment, protectedFragments } = prepareLegacyRegion($(root).html() || "", protectSelector);
      const exactHash = legacyHash(routePath, sourceFragment);
      const exact = entries.find((entry) => entry.hash === exactHash && entry.sourceFragment === sourceFragment);
      const protectedExact = entries.filter((entry) => entry.sourceFragment === sourceFragment &&
        isProtectedCacheEntry(entry) && (entry === exact || legacyPolicyMatches(entry, null)));
      const protectedHistory = entries.filter((entry) => isProtectedCacheEntry(entry));
      const ordered = [...new Set([...protectedExact, ...protectedHistory, ...(exact ? [exact] : []), ...entries])];
      let fallback;
      const currentSources = new Set(fragments.map(({ source }) => source));
      const blocked = new Set();

      for (const entry of ordered) {
        if (candidates.size + blocked.size >= fragments.length && entry !== exact && !isProtectedCacheEntry(entry)) break;
        const exactProtected = protectedExact.includes(entry);
        const isExact = entry === exact || exactProtected;
        if (!isExact && !legacyPolicyMatches(entry, null)) continue;
        if (!alignments.has(entry.hash)) alignments.set(entry.hash, alignEntry(entry, protectSelector, isProtectedCacheEntry(entry)));
        const alignment = alignments.get(entry.hash);
        if (isExact) {
          if (alignment.issue) issues.push(`${entry.hash.slice(0, 12)}: ${alignment.issue}`);
          const uncertain = [...alignment.unresolved].filter((source) => currentSources.has(source));
          if (uncertain.length) issues.push(`${entry.hash.slice(0, 12)}: ${uncertain.length} ambiguous legacy fragment(s)`);
          if (alignment.translated !== undefined && !fallback) {
            fallback = pageFallback($, root, alignment.translated, protectedFragments, entry);
          }
        }
        // Exact input equality and a compatible complete sequence preserve legacy
        // context-specific duplicates at their occurrences, without seeding a shared value.
        const sameSourceSlots = isExact && alignment.occurrences?.length === fragments.length &&
          fragments.every((fragment, index) => {
            const previous = alignment.occurrences[index];
            return fragment.source === previous.source && fragment.blockTag === previous.blockTag &&
              fragment.line === previous.line && fragment.lineCount === previous.lineCount;
          });
        for (const [index, fragment] of fragments.entries()) {
          if (blocked.has(fragment)) continue;
          const occurrence = sameSourceSlots && alignment.ambiguities.has(fragment.source)
            ? alignment.occurrences[index].text : undefined;
          if (isExact && occurrence === undefined && alignment.unresolved.has(fragment.source)) {
            // Do not let a divergent translation from an earlier revision hide ambiguity in an exact match.
            if (!candidates.has(fragment)) blocked.add(fragment);
            continue;
          }
          const text = occurrence ?? alignment.pairs.get(fragment.source);
          if (text === undefined || !accepts(fragment, text) || (!isExact && !legacyPolicyMatches(entry, fragment))) continue;
          const prior = candidates.get(fragment);
          if (!prior) {
            candidates.set(fragment, { text, entry });
          } else if (isProtectedCacheEntry(prior.entry) && isProtectedCacheEntry(entry) &&
            !protectedExact.includes(prior.entry) && prior.text !== text) {
            candidates.delete(fragment);
            blocked.add(fragment);
            issues.push(`${entry.hash.slice(0, 12)}: conflicting protected legacy translations`);
          }
        }
      }
      return { candidates, fallback, issues };
    }
  };
}
