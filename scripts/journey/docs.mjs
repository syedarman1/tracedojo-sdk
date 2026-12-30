// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// Reads the newcomer docs the way a person would: which `tracedojo` commands they
// show, for which CLI, which versions they pin, and what they claim about Python.

/** Docs a newcomer reads first. Paths are relative to the repository root. */
export const NEWCOMER_DOCS = [
  'docs/WORKFLOWS.md',
  'docs/WEBHOOKS.md',
  'README.md',
  'packages/sdk/README.md',
  'packages/python/README.md',
];

/** The JavaScript commands a newcomer meets first. The docs say Python matches them. */
export const NEWCOMER_COMMANDS = [
  'demo',
  'init',
  'test',
  'explain',
  'compare',
  'upload',
  'model-stub',
];

const SHELL_FENCES = new Set(['sh', 'bash', 'shell', 'console', 'zsh']);
const NPX_FLAGS = new Set(['-y', '--yes', '--no-install']);
const SEPARATORS = new Set(['&&', '||', ';', '|', '--']);

/**
 * Finds `tracedojo <subcommand>` invocations in one command line.
 * `npx … tracedojo` is the JavaScript CLI; `python -m tracedojo` is Python; a bare
 * `tracedojo` is Python inside a Python section and JavaScript elsewhere.
 */
export function invocations(line, pythonContext) {
  const tokens = line
    .replace(/^\s*\$\s+/, '')
    .replace(/\s#.*$/, '')
    .split(/\s+/)
    .filter(Boolean);
  const found = [];
  for (let i = 0; i < tokens.length; i++) {
    const match = /^tracedojo(?:@([\w.-]+))?$/.exec(tokens[i]);
    if (!match) continue;
    const previous = tokens[i - 1];
    let language;
    if (previous === '-m') language = 'python';
    else if (previous === 'npx' || NPX_FLAGS.has(previous)) {
      let j = i - 1;
      while (j >= 0 && NPX_FLAGS.has(tokens[j])) j--;
      if (tokens[j] !== 'npx') continue;
      language = 'js';
    } else if (
      previous === undefined ||
      SEPARATORS.has(previous) ||
      /^[A-Z_][A-Z0-9_]*=/.test(previous)
    )
      language = pythonContext ? 'python' : 'js';
    else continue; // e.g. `pip install tracedojo`, `claude mcp add tracedojo`
    const next = tokens[i + 1];
    if (!next || next.startsWith('-') || SEPARATORS.has(next)) continue;
    found.push({ language, subcommand: next, pin: match[1] });
  }
  return found;
}

/**
 * Walks one Markdown document and returns every command it shows in a fenced
 * shell block or an inline code span, every version pin, and every claim about
 * what the Python CLI has.
 */
export function readDoc(doc, text) {
  const lines = text.split('\n');
  const commands = [];
  const pins = [];
  const claims = [];
  const unpinned = [];
  const headings = [];
  let fence = null;
  let paragraph = [];
  let lastParagraph = '';
  let paragraphStart = 0;
  const wholeDocIsPython = doc.includes('packages/python/');
  const inPython = () =>
    wholeDocIsPython || headings.some((h) => /python/i.test(h.text));

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const body = paragraph.join(' ');
    const has = /Python CLI has (.+?)[.;](?:\s|$)/s.exec(body);
    if (has) {
      claims.push({
        doc,
        line: paragraphStart,
        kind: 'python-has',
        commands: [...has[1].matchAll(/`([a-z][a-z-]*)`/g)].map((m) => m[1]),
        text: has[0],
      });
    }
    if (/same (?:commands|flags)[^.]*JavaScript CLI/i.test(body)) {
      claims.push({
        doc,
        line: paragraphStart,
        kind: 'python-same-as-js',
        text: /[^.]*same (?:commands|flags)[^.]*JavaScript CLI[^.]*/i.exec(body)[0].trim(),
      });
    }
    // Joined across line breaks, so a claim wrapped mid-sentence is still found.
    for (const sentence of body.matchAll(/[^.;]*\bJavaScript[- ]only\b[^.;]*/gi)) {
      claims.push({
        doc,
        line: paragraphStart,
        kind: 'js-only',
        commands: [...sentence[0].matchAll(/`([a-z][a-z-]*)`/g)].map((m) => m[1]),
        text: sentence[0].trim(),
      });
    }
    lastParagraph = body;
    paragraph = [];
  };

  lines.forEach((raw, index) => {
    const line = index + 1;
    for (const pin of raw.matchAll(/(?<![\w@/.-])tracedojo@(\d[\w.-]*)/g))
      pins.push({ doc, line, package: 'tracedojo', version: pin[1].replace(/[.,]$/, '') });
    for (const pin of raw.matchAll(/@tracedojo\/sdk@(\d[\w.-]*)/g))
      pins.push({ doc, line, package: '@tracedojo/sdk', version: pin[1].replace(/[.,]$/, '') });
    for (const pin of raw.matchAll(/(?<![\w-])tracedojo(?:\[[\w,]+\])?==(\d[\w.-]*)/g))
      pins.push({ doc, line, package: 'tracedojo (PyPI)', version: pin[1].replace(/[.,]$/, '') });

    const fenceMatch = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/.exec(raw);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence.marker[0] && fenceMatch[1].length >= fence.marker.length) {
        // An unpinned `npx tracedojo` runs whatever npx finds, and `--no-install`
        // fails on a clean machine, unless this same block installs the SDK.
        if (!fence.installsSdk) unpinned.push(...fence.unpinned);
        fence = null;
        lastParagraph = '';
        return;
      }
      if (fence.shell) {
        if (/\bnpm\s+(?:install|i|add)\b.*@tracedojo\/sdk/.test(raw)) fence.installsSdk = true;
        if (/\b(?:pip3?|uv\s+pip|uv)\s+(?:install|add)\b/.test(raw)) fence.python = true;
        for (const found of invocations(raw, fence.python || inPython())) {
          commands.push({ doc, line, source: 'block', text: raw.trim(), ...found });
          if (found.language === 'js' && !found.pin) fence.unpinned.push({ doc, line, text: raw.trim() });
        }
      }
      return;
    }
    if (fenceMatch) {
      flushParagraph();
      fence = {
        marker: fenceMatch[1],
        shell: SHELL_FENCES.has(fenceMatch[2].toLowerCase()),
        installsSdk: false,
        // A block introduced by "In Python:" holds Python commands.
        python: /\bin python:?\s*$/i.test(lastParagraph),
        unpinned: [],
      };
      return;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(raw);
    if (heading) {
      flushParagraph();
      const level = heading[1].length;
      while (headings.length && headings.at(-1).level >= level) headings.pop();
      headings.push({ level, text: heading[2] });
      return;
    }
    if (!raw.trim()) {
      flushParagraph();
      return;
    }
    if (!paragraph.length) paragraphStart = line;
    paragraph.push(raw.trim());
    for (const span of raw.matchAll(/`([^`]+)`/g)) {
      if (!/^\s*(?:npx|tracedojo|python3?|[A-Z_]+=)/.test(span[1])) continue;
      for (const found of invocations(span[1], inPython()))
        commands.push({ doc, line, source: 'inline', text: span[1], ...found });
    }
  });
  flushParagraph();
  return { commands, pins, claims, unpinned };
}
