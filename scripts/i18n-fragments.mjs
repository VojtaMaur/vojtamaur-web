import * as cheerio from "cheerio";

const blockTags = new Set([
  "address", "article", "aside", "blockquote", "caption", "center", "dd", "details",
  "dialog", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "legend", "li", "main",
  "menu", "nav", "ol", "p", "pre", "section", "summary", "table", "tbody", "td", "tfoot", "th",
  "thead", "tr", "ul"
]);

const opaqueTags = new Set([
  "area", "audio", "canvas", "col", "colgroup", "embed", "iframe", "img", "input",
  "math", "meter", "object", "picture", "pre", "progress", "script", "select", "source",
  "style", "svg", "template", "textarea", "track", "video", "wbr"
]);

const inlineMarker = "data-i18n-inline";
const opaqueMarker = "data-i18n-protected";

function isElement(node) {
  return ["tag", "script", "style"].includes(node.type);
}

function partitionInline(nodes, isOpaque) {
  const lines = [[]];
  const breaks = [];
  const parents = [];
  let lists = [lines[0]];

  function open(part) {
    lists.at(-1).push(part);
    lists.push(part.children);
  }

  function visit(node) {
    if (node.name === "br") {
      breaks.push({ node, parents: [...parents] });
      const line = [];
      lines.push(line);
      lists = [line];
      for (const parent of parents) open({ node: parent, children: [] });
      return;
    }

    if (isOpaque(node) || !isElement(node)) {
      lists.at(-1).push({ node });
      return;
    }

    parents.push(node);
    open({ node, children: [] });
    for (const child of node.children) visit(child);
    lists.pop();
    parents.pop();
  }

  for (const node of nodes) visit(node);
  return { lines, breaks };
}

function clonePart($, part) {
  const clone = $(part.node).clone().get(0);
  if (part.children) $(clone).empty().append(part.children.map(child => clonePart($, child)));
  return clone;
}

function serializeParts($, parts) {
  return parts.map(part => $.html(clonePart($, part))).join("");
}

function prepareLine($, parts) {
  const markers = new Map();
  let inlineIndex = 0;
  let protectedIndex = 0;
  let visibleText = "";

  function encode(part) {
    const { node, children } = part;
    if (node.type === "text") {
      visibleText += node.data;
      return $(node).clone().get(0);
    }
    if (!children) {
      const id = `p${protectedIndex++}`;
      markers.set(id, part);
      return $(`<span ${opaqueMarker}="${id}" translate="no" class="notranslate"></span>`).get(0);
    }
    const id = `i${inlineIndex++}`;
    markers.set(id, part);
    const clone = $(node).clone().get(0);
    clone.attribs = { [inlineMarker]: id };
    return $(clone).empty().append(children.map(encode)).get(0);
  }

  const source = parts.map(part => $.html(encode(part))).join("");
  return { source, markers, visibleText };
}

function boundaryPart(parts, side) {
  const meaningful = parts.filter(part => part.node.type !== "text" || part.node.data.trim());
  return side === "left" ? meaningful[0] : meaningful.at(-1);
}

function checkBoundary(parts, parents, side) {
  for (const parent of parents) {
    const edge = boundaryPart(parts, side);
    if (edge?.node !== parent) {
      throw new Error("Translation moved inline markup across a hard line break.");
    }
    parts = edge.children;
  }
}

function decodeLine(text, markers, before, after) {
  if (typeof text !== "string" || !text.trim()) throw new Error("Empty fragment translation.");
  const fragment = cheerio.load(text, {}, false);
  if (!fragment.root().text().trim()) throw new Error("Empty fragment translation.");
  const used = new Set();

  function decode(node) {
    if (node.type === "text") return { node };
    const inline = node.attribs?.[inlineMarker];
    const opaque = node.attribs?.[opaqueMarker];
    const id = inline ?? opaque;
    const original = markers.get(id);
    if (!original || used.has(id) || Boolean(original.children) !== (inline !== undefined) ||
        (inline !== undefined && opaque !== undefined) ||
        (inline !== undefined && node.name !== original.node.name) ||
        (opaque !== undefined && (node.name !== "span" || node.children.length > 0))) {
      throw new Error("Translation changed inline markup or a protected placeholder.");
    }
    used.add(id);
    return inline === undefined ? original : { node: original.node, children: node.children.map(decode) };
  }

  const parts = fragment.root().contents().toArray().map(decode);
  if (used.size !== markers.size) throw new Error("Translation omitted inline markup or a protected placeholder.");
  checkBoundary(parts, before, "left");
  checkBoundary(parts, after, "right");
  return parts;
}

function joinLines(left, right, { node, parents }, depth = 0) {
  const parent = parents[depth];
  if (!parent) return [...left, { node }, ...right];

  const leftEdge = boundaryPart(left, "right");
  const rightEdge = boundaryPart(right, "left");
  const leftIndex = left.lastIndexOf(leftEdge);
  const rightIndex = right.indexOf(rightEdge);
  const joined = joinLines(
    [...leftEdge.children, ...left.slice(leftIndex + 1)],
    [...right.slice(0, rightIndex), ...rightEdge.children],
    { node, parents },
    depth + 1
  );
  return [...left.slice(0, leftIndex), { node: parent, children: joined }, ...right.slice(rightIndex + 1)];
}

/**
 * Plan the translatable inline runs inside a rendered article. Block containers
 * and hard breaks stay in the local DOM. Inline markers carry the translation
 * formatting; the current source supplies the actual attributes and media.
 */
export function planFragments($, root, protectSelector) {
  const fragments = [];
  let nextGroup = 0;

  function isOpaque(node) {
    return node.type === "comment" || node.type === "directive" ||
      (isElement(node) && (opaqueTags.has(node.name) || (protectSelector && $(node).is(protectSelector))));
  }

  function planRun(nodes, owner, slot) {
    if (nodes.length === 0) return;
    const group = nextGroup++;
    const { lines, breaks } = partitionInline(nodes, isOpaque);
    const renderedLines = [...lines];
    let mounted = nodes;

    function apply() {
      const combined = breaks.reduce(
        (result, boundary, index) => joinLines(result, renderedLines[index + 1], boundary),
        renderedLines[0]
      );
      const next = combined.map(part => clonePart($, part));
      $(mounted[0]).replaceWith(next);
      $(mounted.slice(1)).remove();
      mounted = next;
    }

    for (const [line, parts] of lines.entries()) {
      const { source, markers, visibleText } = prepareLine($, parts);
      const characters = [...visibleText.trim()].length;
      if (characters === 0) continue;
      function decode(text) {
        return decodeLine(text, markers, breaks[line - 1]?.parents ?? [], breaks[line]?.parents ?? []);
      }
      fragments.push({
        source,
        characters,
        visibleText,
        inputHtml: serializeParts($, parts),
        blockTag: owner.name,
        slot,
        group,
        line,
        lineCount: lines.length,
        validate(text) {
          decode(text);
        },
        apply(text) {
          renderedLines[line] = decode(text);
          apply();
        }
      });
    }
  }

  function visit(owner, path) {
    let run = [];
    let runStart = 0;
    for (const [index, node] of (owner.children ?? []).entries()) {
      if (blockTags.has(node.name) && isElement(node)) {
        planRun(run, owner, [...path, runStart].join("."));
        run = [];
        if (node.name !== "hr" && !isOpaque(node)) visit(node, [...path, index]);
        continue;
      }
      if (run.length === 0) runStart = index;
      run.push(node);
    }
    planRun(run, owner, [...path, runStart].join("."));
  }

  if (!isOpaque(root)) visit(root, []);
  return fragments;
}
