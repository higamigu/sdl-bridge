export interface ScriptSpan {
  start: number;
  end: number;
  extension: string;
}

interface OpenTag {
  name: string;
  attributes: ReadonlyMap<string, string>;
  selfClosing: boolean;
  /** Offset just after the closing `>`. */
  end: number;
}

/** Elements whose content is text up to their own closing tag. */
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title"]);

function scriptExtension(lang: string | undefined): string {
  switch (lang?.toLowerCase()) {
    case "ts":
      return ".ts";
    case "tsx":
      return ".tsx";
    case "jsx":
      return ".jsx";
    default:
      return ".js";
  }
}

/** Read the open tag at `start`, or return undefined if there is none. */
function readOpenTag(code: string, start: number): OpenTag | undefined {
  const tagName = /<([a-z][^\s/>]*)/iy;
  tagName.lastIndex = start;
  const name = tagName.exec(code)?.[1];
  if (name === undefined) {
    return undefined;
  }
  const attributes = new Map<string, string>();
  const attribute =
    /([^\s/>][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/y;
  let index = tagName.lastIndex;
  while (index < code.length) {
    if (code[index] === ">") {
      return {
        name,
        attributes,
        selfClosing: code[index - 1] === "/",
        end: index + 1,
      };
    }
    attribute.lastIndex = index;
    const match = attribute.exec(code);
    if (match === null) {
      index += 1; // Whitespace or "/".
      continue;
    }
    attributes.set(match[1] ?? "", match[2] ?? match[3] ?? match[4] ?? "");
    index = attribute.lastIndex;
  }
  return undefined;
}

/** Find the first `</name>` at or after `from`, or return -1. */
function findCloseTag(code: string, name: string, from: number): number {
  const closeTag = /<\/([a-z][^\s/>]*)(?=[\s>])/gi;
  closeTag.lastIndex = from;
  for (let match = closeTag.exec(code); match !== null; match = closeTag.exec(code)) {
    if (match[1]?.toLowerCase() === name.toLowerCase()) {
      return match.index;
    }
  }
  return -1;
}

/** Find the `</template>` that closes an HTML template, or return -1. */
function findTemplateEnd(code: string, from: number): number {
  const token = /<!--|\{\{|<\/template(?=[\s>])|<[a-z]/gi;
  let depth = 1;
  token.lastIndex = from;
  for (let match = token.exec(code); match !== null; match = token.exec(code)) {
    if (match[0] === "<!--") {
      const end = code.indexOf("-->", token.lastIndex);
      if (end === -1) {
        return -1;
      }
      token.lastIndex = end + "-->".length;
    } else if (match[0] === "{{") {
      const end = code.indexOf("}}", token.lastIndex);
      if (end !== -1) {
        token.lastIndex = end + "}}".length;
      }
    } else if (match[0].startsWith("</")) {
      depth -= 1;
      if (depth === 0) {
        return match.index;
      }
    } else {
      const tag = readOpenTag(code, match.index);
      if (tag === undefined) {
        return -1;
      }
      token.lastIndex = tag.end;
      if (tag.selfClosing) {
        continue;
      }
      if (tag.name === "template") {
        depth += 1;
      } else if (RAW_TEXT_ELEMENTS.has(tag.name)) {
        const end = findCloseTag(code, tag.name, tag.end);
        if (end === -1) {
          return -1;
        }
        token.lastIndex = end;
      }
    }
  }
  return -1;
}

/**
 * Locate the bodies of the top-level `<script>` / `<script setup>` blocks of a
 * Vue SFC. Blocks are delimited as the Vue compiler does it: only an HTML
 * `<template>` has nested markup, and every other block is text up to its first
 * closing tag. A literal `</script>` in a string or comment therefore ends the
 * script, and has to be written as `<\/script>`.
 */
export function findScriptSpans(code: string): ScriptSpan[] {
  const spans: ScriptSpan[] = [];
  const token = /<!--|<[a-z]/gi;
  for (let match = token.exec(code); match !== null; match = token.exec(code)) {
    if (match[0] === "<!--") {
      const end = code.indexOf("-->", token.lastIndex);
      if (end === -1) {
        break;
      }
      token.lastIndex = end + "-->".length;
      continue;
    }
    const tag = readOpenTag(code, match.index);
    if (tag === undefined) {
      break;
    }
    token.lastIndex = tag.end;
    if (tag.selfClosing) {
      continue;
    }
    const lang = tag.attributes.get("lang");
    const isHtmlTemplate =
      tag.name === "template" && (lang === undefined || lang === "" || lang === "html");
    const end = isHtmlTemplate
      ? findTemplateEnd(code, tag.end)
      : findCloseTag(code, tag.name, tag.end);
    if (end === -1) {
      continue; // Unclosed block: keep looking for scripts after its open tag.
    }
    if (tag.name.toLowerCase() === "script") {
      spans.push({ start: tag.end, end, extension: scriptExtension(lang) });
    }
    // A closing tag does not match `token`, so the scan resumes after it.
    token.lastIndex = end;
  }
  return spans;
}
