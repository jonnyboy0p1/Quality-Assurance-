#!/usr/bin/env node
/**
 * Public build of PS Piles.
 *
 * Keeps Counts, Shift Handoff, Rank, Discrepancies, and Trend, and reads
 * whichever count-portal site is open. Rank and Discrepancies are how a building
 * sees which shift added piles, which shift cleared them, and which crew
 * cleared the most PS across a week or month. Handoff Integrity and Roster
 * roster capture are marked @public-omit in "PS Piles.user.js" and dropped
 * here.
 *
 * History pulls stay, because Rank and Discrepancies need a week, month, or
 * quarter of saved counts. The integrity-only branches of that pull are
 * omitted. A shared historyEosSlot helper covers the blank-report EOS rule.
 *
 * Stylesheet pruning drops a selector only when every class and id in it is
 * absent from the kept script. Selectors that still name a kept class stay,
 * including when they share a rule with a private selector.
 *
 * Usage: node tools/build-public.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SOURCE = path.join(ROOT, 'PS Piles.user.js');
const OUT = path.join(ROOT, 'public', 'Piles.user.js');

const FORBIDDEN = [
  { name: 'Roster', re: /roster/i },
  { name: 'integrity', re: /\bintegrity\b/i },
  { name: 'SITE1', re: /\bsite1\b/i },
  { name: 'PS Piles', re: /PS Piles/ },
  { name: 'pspiles', re: /pspiles/i },
  { name: 'roster', re: /roster/i },
  { name: 'Handoff Integrity', re: /Handoff Integrity/ },
  { name: 'Slack sender', re: /PILES_SENDER|SLACK_WEBHOOK|GM_xmlhttpRequest|127\.0\.0\.1|hooks\.slack\.com/ }
];

const CSS_MUST_KEEP = [
  ':host',
  '.summary-strip',
  '#dayTable',
  '.page-tab',
  '#countsPage',
  '#handoffPage',
  '#rankPage',
  '#discrepanciesPage',
  '.standings',
  '.discrepancy-record',
  '#trendPage',
  '.ops-planner',
  '.compact-overview',
  '.forecast-card',
  '#areaChart',
  '.tablewrap',
  '.projection-kpi',
  '.data-health',
  '.sharebox',
  '.resize-grip',
  '.palette-menu',
  '#dayChange'
];

function stripMarked(source) {
  const marker = /\/\*\s*@public-omit:(start|end)\b[\s\S]*?\*\//g;
  let out = '';
  let depth = 0;
  let last = 0;
  let match;
  while ((match = marker.exec(source))) {
    if (depth === 0) out += source.slice(last, match.index);
    if (match[1] === 'start') depth++;
    else if (depth === 0) throw new Error('Unbalanced @public-omit:end near: ' + source.slice(match.index, match.index + 40));
    else depth--;
    last = match.index + match[0].length;
  }
  if (depth !== 0) throw new Error('Unclosed @public-omit region (' + depth + ' still open)');
  out += source.slice(last);
  return out.split('\n').filter(function (line) {
    return line.indexOf('@public-omit-line') === -1;
  }).map(function (line) {
    const insert = /^(\s*)\/\/ @public-insert\s*(.*)$/.exec(line);
    return insert ? insert[1] + insert[2] : line;
  }).join('\n');
}

function renamePublic(source) {
  let out = source;
  out = out.replace(/integrityAreaRows/g, 'breakdownRows');
  out = out.replace(/integrityAdjustedTotal/g, 'adjustedTotal');
  out = out.replace(/PS Piles/g, 'Piles');
  out = out.replace(/pspiles/gi, 'piles');
  out = out.replace(
    /\n \* Public build \(Counts, Shift Handoff, Rank, Discrepancies, and Trend, any count-portal site\):\n \* node tools\/build-public\.js writes public\/Piles\.user\.js\.\n \* @public-omit regions stay in this file and are left out of that one\.\n/,
    '\n'
  );
  out = out.replace('// @namespace    site1-quality', '// @namespace    piles');
  // Slack posting is omitted, so drop the grant and hosts it alone needs.
  out = out.replace(/^\/\/ @grant\s+GM_xmlhttpRequest\s*\n/m, '');
  out = out.replace(/^\/\/ @connect\s+127\.0\.0\.1\s*\n/m, '');
  out = out.replace(/^\/\/ @connect\s+hooks\.slack\.com\s*\n/m, '');
  out = out.replace(
    /\/\/ @description\s+.*/,
    '// @description  By Day pile tracker for count-portal. Counts, shift handoff, rank, discrepancies, and trend on whichever site is open.'
  );
  const sites = [
    '  function siteCodeFromLocation() {',
    '    var match = location.pathname.match(/\\/([A-Za-z0-9]+)\\/icqa\\/piles/i);',
    "    return match ? match[1].toUpperCase() : '';",
    '  }',
    '  var SITES = [siteCodeFromLocation()].filter(Boolean);'
  ].join('\n');
  if (out.indexOf("var SITES = ['SITE1'];") === -1) {
    throw new Error('Site list marker is missing; the public build cannot generalize it');
  }
  out = out.replace("  var SITES = ['SITE1'];", sites);
  if (out.indexOf("return m ? m[1] : '/SITE1/icqa/piles';") === -1) {
    throw new Error('pilesBase fallback is missing');
  }
  out = out.replace(
    "return m ? m[1] : '/SITE1/icqa/piles';",
    'return m ? m[1] : location.pathname;'
  );
  return out;
}

function extractCss(source) {
  const start = source.indexOf('  var CSS = [');
  const end = source.indexOf("  ].join('\\n');", start);
  if (start < 0 || end < 0) throw new Error('Could not find the stylesheet array');
  const literal = source.slice(start + '  var CSS = '.length, end + '  ]'.length);
  const css = new Function('return (' + literal + ").join('\\n')")();
  return { start: start, end: end + "  ].join('\\n');".length, css: css };
}

function splitSelectors(selector) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '(' || ch === '[') depth++;
    else if ((ch === ')' || ch === ']') && depth) depth--;
    if (ch === ',' && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function selectorTokens(selector) {
  return {
    ids: Array.from(selector.matchAll(/#([A-Za-z_][\w-]*)/g), function (match) { return match[1]; }),
    classes: Array.from(selector.matchAll(/\.([A-Za-z_][\w-]*)/g), function (match) { return match[1]; })
  };
}

function selectorKept(selector, used) {
  const tokens = selectorTokens(selector);
  if (!tokens.ids.length && !tokens.classes.length) return true;
  return tokens.ids.every(function (id) { return used.indexOf(id) !== -1; }) &&
    tokens.classes.every(function (name) { return used.indexOf(name) !== -1; });
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseRules(css) {
  const rules = [];
  let i = 0;
  let prelude = '';
  const text = stripCssComments(css);
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      prelude += ch;
      i++;
      while (i < text.length && text[i] !== quote) {
        prelude += text[i];
        if (text[i] === '\\' && i + 1 < text.length) { prelude += text[++i]; }
        i++;
      }
      if (i < text.length) prelude += text[i++];
      continue;
    }
    if (ch !== '{') {
      prelude += ch;
      i++;
      continue;
    }
    let depth = 1;
    let body = '';
    i++;
    while (i < text.length && depth) {
      const c = text[i];
      if (c === "'" || c === '"') {
        const quote = c;
        body += c;
        i++;
        while (i < text.length && text[i] !== quote) {
          body += text[i];
          if (text[i] === '\\' && i + 1 < text.length) { body += text[++i]; }
          i++;
        }
        if (i < text.length) body += text[i++];
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (!depth) { i++; break; }
      }
      body += c;
      i++;
    }
    rules.push({ prelude: prelude.trim(), body: body });
    prelude = '';
  }
  if (prelude.trim()) rules.push({ prelude: prelude.trim(), body: null });
  return rules;
}

function pruneBlock(css, used) {
  const kept = [];
  parseRules(css).forEach(function (rule) {
    if (rule.body === null) {
      if (rule.prelude) kept.push(rule.prelude);
      return;
    }
    const at = /^@(media|container|supports)\b/i.exec(rule.prelude);
    if (at) {
      const inner = pruneBlock(rule.body, used);
      if (inner.trim()) kept.push(rule.prelude + ' {' + inner + '}');
      return;
    }
    if (/^@keyframes\b/i.test(rule.prelude)) {
      kept.push(rule.prelude + ' {' + rule.body + '}');
      return;
    }
    const selectors = splitSelectors(rule.prelude).filter(function (selector) {
      return selectorKept(selector, used);
    });
    if (selectors.length) kept.push(selectors.join(', ') + ' {' + rule.body + '}');
  });
  return kept.join('\n');
}

function pruneStylesheet(css, scriptWithoutCss) {
  let pruned = pruneBlock(css, scriptWithoutCss);
  pruned = pruned.replace(/@keyframes\s+([\w-]+)\s*\{[\s\S]*?\}/g, function (block, name) {
    const mentioned = pruned.indexOf(name) !== pruned.lastIndexOf(name);
    return mentioned ? block : '';
  });
  CSS_MUST_KEEP.forEach(function (selector) {
    if (css.indexOf(selector) !== -1 && pruned.indexOf(selector) === -1) {
      throw new Error('Stylesheet pruning dropped a kept selector: ' + selector);
    }
  });
  ['.integrity-kpi', '.ops-zone-status', '#integrityPage']
    .forEach(function (selector) {
      if (pruned.indexOf(selector) !== -1) {
        throw new Error('Stylesheet pruning kept a private selector: ' + selector);
      }
    });
  return pruned.trim() + '\n';
}

function encodeStylesheet(css) {
  return '  var CSS = [\n' + css.split('\n').map(function (line) {
    return "    '" + line.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "',";
  }).join('\n') + "\n  ].join('\\n');";
}

function assertClean(source) {
  const lines = source.split('\n');
  FORBIDDEN.forEach(function (rule) {
    lines.forEach(function (line, index) {
      if (rule.re.test(line)) {
        throw new Error('Private name "' + rule.name + '" remains at output line ' + (index + 1) + ': ' + line.trim().slice(0, 180));
      }
    });
  });
}

function countFns(source) {
  const names = [];
  source.replace(/(^|\n) {2}(?:async )?function ([A-Za-z0-9_]+)\s*\(/g, function (_, lead, name) {
    names.push(name);
    return _;
  });
  return names;
}

function build(source) {
  const beforeFns = countFns(source);
  let out = renamePublic(stripMarked(source));
  const css = extractCss(out);
  const withoutCss = out.slice(0, css.start) + out.slice(css.end);
  const pruned = pruneStylesheet(css.css, withoutCss);
  out = out.slice(0, css.start) + encodeStylesheet(pruned) + out.slice(css.end);
  assertClean(out);
  const afterFns = countFns(out);
  const removed = beforeFns.filter(function (name) { return afterFns.indexOf(name) === -1; });
  return {
    source: out,
    removed: removed,
    lines: out.split('\n').length,
    inputLines: source.split('\n').length
  };
}

function main() {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const result = build(source);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, result.source);
  execFileSync(process.execPath, ['--check', OUT], { stdio: 'inherit' });
  console.log('Public build: ' + result.lines + ' lines (from ' + result.inputLines + '), ' +
    result.removed.length + ' functions removed');
  console.log('Wrote ' + OUT);
}

module.exports = { build, stripMarked, SOURCE, OUT };

if (require.main === module) main();
