/**
 * Regenerates app/styles/critical-public.css: the subset of the built
 * stylesheet that the public (unauthenticated) entry pages actually use for
 * first paint. Run against a locally running production build:
 *
 *   node .bin/extract-critical-css.mjs http://localhost:3000
 *
 * The root layout inlines this file on unauthenticated routes so first paint
 * does not wait on the full stylesheet round trip.
 */
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const BASE_URL = process.argv[2] ?? 'http://localhost:3000';

const PUBLIC_PAGES = ['/signin', '/signup', '/forgot-password', '/check-email'];

const VIEWPORTS = [
  { width: 412, height: 823 },
  { width: 1440, height: 900 },
];

const browser = await chromium.launch();

const usedRanges = new Map();
let stylesheetText = null;

for (const viewport of VIEWPORTS) {
  const page = await browser.newPage({ viewport });

  for (const path of PUBLIC_PAGES) {
    await page.coverage.startCSSCoverage();
    await page.goto(`${BASE_URL}${path}`, { waitUntil: 'networkidle' });
    const coverage = await page.coverage.stopCSSCoverage();

    for (const entry of coverage) {
      if (!entry.url.includes('/assets/app-')) {
        continue;
      }

      stylesheetText = entry.text;

      for (const range of entry.ranges) {
        const key = `${range.start}-${range.end}`;

        if (!usedRanges.has(key)) {
          usedRanges.set(key, range);
        }
      }
    }
  }

  await page.close();
}

await browser.close();

if (!stylesheetText) {
  throw new Error('the built stylesheet was never loaded; is the production server running?');
}

const ranges = [...usedRanges.values()].sort((a, b) => a.start - b.start);

// Coverage ranges for rules inside an @media block cover the rule text only,
// not the surrounding at-rule, so slicing them verbatim produces invalid CSS.
// Index every @media block so used ranges can be re-wrapped in their prelude.
const mediaBlocks = [];
const mediaPattern = /@media[^{]*\{/g;

for (let match = mediaPattern.exec(stylesheetText); match; match = mediaPattern.exec(stylesheetText)) {
  let depth = 1;
  let index = match.index + match[0].length;

  while (index < stylesheetText.length && depth > 0) {
    const char = stylesheetText[index];

    if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
    }

    index += 1;
  }

  mediaBlocks.push({
    prelude: match[0].slice(0, -1).trim(),
    preludeStart: match.index,
    bodyStart: match.index + match[0].length,
    bodyEnd: index - 1,
  });
}

// Coverage reports the prelude condition of a used @media rule as its own
// range; those are re-created by the wrapping below, so drop them.
const isMediaPrelude = (range) =>
  mediaBlocks.some((block) => range.start >= block.preludeStart && range.end <= block.bodyStart);

// A range is wrapped in the prelude of the media block whose body contains it.
// Group by enclosing block first so overlapping ranges only merge within the
// same context and never straddle an at-rule boundary.
const blockIndexFor = (range) =>
  mediaBlocks.findIndex((block) => range.end > block.bodyStart && range.end <= block.bodyEnd);

const groups = [];

for (const rawRange of ranges.filter((r) => !isMediaPrelude(r))) {
  const blockIndex = blockIndexFor(rawRange);

  // A coverage range can straddle from the @media prelude into the block
  // body; clamp it to the body since the prelude is re-created when wrapping.
  const range =
    blockIndex >= 0 && rawRange.start < mediaBlocks[blockIndex].bodyStart
      ? { start: mediaBlocks[blockIndex].bodyStart, end: rawRange.end }
      : rawRange;
  const last = groups[groups.length - 1];

  if (last && last.blockIndex === blockIndex && range.start <= last.end) {
    last.end = Math.max(last.end, range.end);
  } else {
    groups.push({ blockIndex, start: range.start, end: range.end });
  }
}

const wrapRange = ({ blockIndex, start, end }) => {
  const text = stylesheetText.slice(start, end);

  return blockIndex >= 0 ? `${mediaBlocks[blockIndex].prelude}{${text}}` : text;
};

// CSS coverage never reports @font-face rules, but the entry pages paint with
// these fonts, so carry every @font-face block over verbatim. This also lets
// the browser discover the text font at document parse time instead of after
// the stylesheet round trip.
const fontFaceRules = stylesheetText.match(/@font-face\{[^}]*\}/g) ?? [];

const critical = [...fontFaceRules, ...groups.map(wrapRange)].join('\n');

writeFileSync(new URL('../app/styles/critical-public.css', import.meta.url), critical);

console.log(
  `[CriticalCSS]: ${groups.length} rule ranges, ${(critical.length / 1024).toFixed(1)}KB of ${(stylesheetText.length / 1024).toFixed(1)}KB`,
);
