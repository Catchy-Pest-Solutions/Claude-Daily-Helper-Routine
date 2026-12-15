#!/usr/bin/env node
// Step 2: the quote PDF, from record.json + the routine's words.json.
//   node daily-routine/remediation-quote/render.js --dir $S
// Writes $S/quote.html and $S/quote.pdf; prints { status: "rendered", pages }.
// Refuses words.json that breaks the rules (lib/record.js checkWords).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('../lead-followup/lib/env');
const { launch, pdfPageCount } = require('../lead-followup/lib/chrome');
const { renderString } = require('../lead-followup/lib/template');
const P = require('./lib/pricing');
const R = require('./lib/record');
const { loadConfig, readJson, writeJson, LOGO } = require('./lib/common');

const $ = (n) => P.dollars(n);
const MAX_PHOTOS = 3;

// Short names for the option cards on page 1 (the full wording is on the
// comparison page).
const SHORT = {
  liner: '20 mil liner, floor and walls',
  treatment: 'Bora-Care with Mold-Care',
  insulation: 'Old insulation removed',
  debris: 'Debris hauled out',
  vents: 'Foundation vents sealed',
  dehumidifier: 'AprilAire dehumidifier',
  wallInsulation: 'Foundation wall insulation',
  sump: 'Sump pump and drainage',
  piers: 'Piers wrapped',
  accessDoor: 'New sealed access door',
  ground: 'Entry points sealed, foundation to the windows',
  foundationVents: 'Foundation vents screened',
  exhaustVents: 'Dryer and exhaust vent guards',
  garageDoors: 'Garage door seals',
  digDefense: 'Dig barrier at decks and porches',
  upper: 'Entry points sealed, windows to the roof',
  gableVents: 'Gable vents screened',
  ridgeVent: 'Ridge vent guard',
};
const SCOPE_NAMES = { encapsulation: 'Crawl space encapsulation', exclusion: 'Exclusion (keeping animals out)' };

function headline(record) {
  const s = record.scopes;
  if (s.length === 2) return 'Your encapsulation and exclusion quote';
  return s[0] === 'encapsulation' ? 'Your crawl space encapsulation quote' : 'Your home exclusion quote';
}

function paymentText(p) {
  const after = p.steps.filter((s) => !/^Deposit/.test(s.when));
  return after.map((s) => (s.monthly ? `${s.when} of ${$(s.monthly[0])}` : `${$(s.amount)} ${s.when.toLowerCase()}`)).join(', then ');
}

// The template's data. photoFile(id) -> file path or null.
function pdfModel(record, words, config, { photoFile, testMode, today }) {
  const complete = record.options.complete;
  const essential = record.options.essential;
  const keyOf = (l) => `${l.scope}:${l.key}`;
  const inEssential = new Set(essential.lines.filter((l) => l.text).map(keyOf));
  const extras = complete.lines.filter((l) => l.text && !inEssential.has(keyOf(l)));
  const options = [complete, essential].map((o) => ({
    name: o.name,
    rec: o.key === 'complete',
    total: $(o.total),
    years: o.warranty.years,
    credit: o.credit ? $(o.credit) : null,
    plusLabel: o.key === 'complete' ? 'Everything in Essential, plus:' : null,
    highlights: (o.key === 'complete' ? extras : o.lines.filter((l) => l.text)).map((l) => SHORT[l.key] || l.text),
    payments: o.payments.map((p) => ({ label: p.label, deposit: p.deposit ? $(p.deposit) : null, rest: paymentText(p) })),
  }));
  const compare = [];
  for (const sc of record.scopes) {
    if (record.scopes.length > 1) compare.push({ group: SCOPE_NAMES[sc] });
    for (const l of complete.lines.filter((x) => x.text && x.scope === sc)) compare.push({ text: l.text, e: inEssential.has(keyOf(l)) });
  }
  const findings = R.problems(record).map((p) => {
    const photos = p.photos.map(photoFile).filter(Boolean).slice(0, MAX_PHOTOS).map((f) => `file://${f}`);
    return { label: p.label, reading: p.reading, text: String(words.findings[p.key]).trim(), coveredBy: p.coveredBy, outOfScope: p.outOfScope, photos, hasPhotos: photos.length > 0 };
  });
  const encapLater = record.scopes.includes('encapsulation') && config.briostack.jobsFrom.encapsulation > today;
  const deposits = [complete, essential].some((o) => o.payments.some((p) => p.deposit));
  const startNote = encapLater ? `encapsulation crews start ${R.fmtDate(config.briostack.jobsFrom.encapsulation)}` : null;
  const days = Math.max(...Object.values(complete.crewDays));
  return {
    testMode,
    quoteId: record.quoteId,
    date: R.fmtDate(record.sentDate),
    validUntil: R.fmtDate(record.validUntil),
    repName: record.rep.name,
    repFirst: record.rep.first,
    customerName: record.customer.name,
    address: record.customer.address,
    headline: headline(record),
    summary: String(words.summary).trim(),
    logoUrl: `file://${LOGO}`,
    options,
    compare,
    essentialTotal: $(essential.total),
    completeTotal: $(complete.total),
    depositNote: deposits ? `A 25% deposit gets you on the schedule (jobs of $1,000 or more). ${startNote ? `Our ${startNote}; reserve your spot now.` : 'We schedule your crew as soon as it is in.'}` : null,
    findings,
    photoHeight: findings.length <= 2 ? 210 : findings.length <= 4 ? 170 : 140,
    clear: record.checklist.filter((c) => c.status === 'clear').map((c) => c.label.toLowerCase()).join(', ') || null,
    unchecked: record.checklist.filter((c) => c.status === 'unknown').map((c) => c.label.toLowerCase()).join(', ') || null,
    homeownerHome: record.homeownerHome,
    years: complete.warranty.years,
    annualFee: $(complete.warranty.annualFee),
    hasEncapsulation: record.scopes.includes('encapsulation'),
    hasExclusion: record.scopes.includes('exclusion'),
    startNote,
    plural: days > 1,
    officePhone: config.officePhone,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['dir'] });
  const dir = args.dir;
  if (!dir) throw new Error('usage: render.js --dir <dir>');
  const config = loadConfig();
  const record = readJson(path.join(dir, 'record.json'));
  const words = readJson(path.join(dir, 'words.json'));
  const errors = R.checkWords(words, record);
  if (errors.length) throw new Error(`words.json: ${errors.join('; ')}`);
  const photoFile = (id) => {
    const f = path.join(dir, 'photos', `${id}.jpg`);
    return fs.existsSync(f) ? path.resolve(f) : null;
  };
  const model = pdfModel(record, words, config, { photoFile, testMode: config.testMode, today: record.sentDate });
  const html = renderString(fs.readFileSync(path.join(__dirname, 'templates', 'quote.html'), 'utf8'), [model]);
  const htmlPath = path.join(dir, 'quote.html');
  fs.writeFileSync(htmlPath, html);
  const chrome = await launch();
  try {
    const page = await chrome.open(htmlPath, { width: 816, height: 1056 });
    const pdf = await page.pdf();
    await page.close();
    const pages = pdfPageCount(pdf);
    if (pages > 6) throw new Error(`the quote PDF is ${pages} pages; shorten the findings`);
    fs.writeFileSync(path.join(dir, 'quote.pdf'), pdf);
    const status = { status: 'rendered', pages, bytes: pdf.length };
    writeJson(path.join(dir, 'render.json'), status);
    console.log(JSON.stringify(status));
  } finally {
    await chrome.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`render failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { pdfModel, headline, paymentText };
