#!/usr/bin/env node
// Builds the WordPress page for the remediation quote app:
//   wordpress/quote-page.html (source) + lib/pricing.js + config.json
//   -> wordpress/quote-page.dist.html (paste into a Custom HTML block).
//
//   node daily-routine/remediation-quote/build.js [--url <Apps Script /exec URL>]
//
// The Apps Script URL comes from --url, else REMEDIATION_RELAY_URL, else the
// saved relayUrl in config.json. Fails if the page would contain an ampersand
// (WordPress turns it into &amp; and the script stops working).
'use strict';

const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const AMP = String.fromCharCode(38);

function build(opts = {}) {
  const config = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8'));
  const source = fs.readFileSync(path.join(DIR, 'wordpress', 'quote-page.html'), 'utf8');
  const pricing = fs.readFileSync(path.join(DIR, 'lib', 'pricing.js'), 'utf8');
  const url = opts.url || process.env.REMEDIATION_RELAY_URL || config.relayUrl || '';

  // Only what the page needs (no internal notes).
  const book = strip(config.pricing);
  const checklist = config.checklist.map((c) => ({
    key: c.key, area: c.area, scope: c.scope, plan: c.plan, label: c.label, hint: c.hint, reading: c.reading, hidden: c.hidden,
  }));

  let page = source
    .replace('/*@@PRICING_JS@@*/', () => pricing)
    .replace('/*@@APPS_SCRIPT_URL@@*/', () => url)
    .replace('/*@@PRICEBOOK@@*/null', () => JSON.stringify(book))
    .replace('/*@@CHECKLIST@@*/[]', () => JSON.stringify(checklist))
    .replace('/*@@CALL_DAYS@@*/[0, 3]', () => JSON.stringify(config.callDays))
    .replace('/*@@SCOPE_OF_WORK@@*/null', () => JSON.stringify(strip(config.scopeOfWork)))
    .replace('/*@@QUOTE_DAYS@@*/90', () => String(config.quoteDays));
  // The source's own notes (it says how to build) aren't needed on the site.
  page = page.replace(/^<!--[\s\S]*?-->\s*/, '');

  const left = page.match(/\/\*@@[A-Z_]+@@\*\//g);
  if (left) throw new Error('placeholders not filled: ' + left.join(', '));
  const at = page.indexOf(AMP);
  if (at >= 0) {
    const line = page.slice(0, at).split('\n').length;
    throw new Error('the page contains an ampersand on line ' + line + ': ' + page.split('\n')[line - 1].trim().slice(0, 120));
  }
  return { page, url, version: book.version };
}

function strip(v) {
  if (Array.isArray(v)) return v.map(strip);
  if (v === null || typeof v !== 'object') return v;
  const out = {};
  for (const k of Object.keys(v)) if (!k.startsWith('_')) out[k] = strip(v[k]);
  return out;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--url');
  const { page, url, version } = build({ url: i >= 0 ? args[i + 1] : undefined });
  const out = path.join(DIR, 'wordpress', 'quote-page.dist.html');
  fs.writeFileSync(out, page);
  console.log(`wrote ${path.relative(process.cwd(), out)} (${page.length} chars, price book ${version})`);
  if (!url) console.log('No Apps Script URL yet: the page only works as ?k=demo until you rebuild with --url.');
}

module.exports = { build };
