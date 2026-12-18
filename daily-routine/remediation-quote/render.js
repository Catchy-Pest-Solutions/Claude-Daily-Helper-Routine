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
  foundationVents: 'Steel guards on foundation vents',
  replaceVents: 'Damaged foundation vents replaced',
  roof: 'Roof safety setup',
  exhaustVents: 'Dryer and exhaust vent guards',
  garageDoors: 'Garage door seals',
  digDefense: 'Dig barrier at decks and porches',
  upper: 'Entry points sealed, windows to the roof',
  removal: 'Old attic insulation vacuumed out',
  sanitize: 'Attic sanitized and deodorized',
  airSeal: 'Attic air sealed before insulating',
  hatch: 'Insulated attic hatch cover',
  gableVents: 'Gable vents screened',
  ridgeVent: 'Ridge vent guard',
  tubes: 'One-way bat tubes',
  nests: 'Nesting sites cleaned and sanitized',
  returnVisit: 'Return visit: tubes down, spots sealed',
  guanoRemoval: 'Guano-soiled attic insulation removed',
  atticSanitize: 'Whole attic sanitized',
};
const SCOPE_NAMES = { encapsulation: 'Crawl space encapsulation', exclusion: 'Exclusion (keeping animals out)', bat: 'Bat removal', attic: 'Attic insulation replacement' };
const HEAD_WORDS = { encapsulation: 'crawl space encapsulation', exclusion: 'exclusion', bat: 'bat removal and exclusion', attic: 'attic insulation' };

function headline(record) {
  // A bat job's exclusion is part of "bat removal and exclusion".
  const s = record.scopes.filter((x) => !(x === 'exclusion' && record.scopes.includes('bat')));
  if (s.length === 1 && s[0] === 'exclusion') return 'Your home exclusion quote';
  const w = s.map((x) => (s.length > 1 ? HEAD_WORDS[x].replace('crawl space ', '').replace(' and exclusion', '') : HEAD_WORDS[x]));
  return `Your ${w.length > 1 ? `${w.slice(0, -1).join(', ')} and ${w[w.length - 1]}` : w[0]} quote`;
}

// A card's short name; blown-in insulation names its R-value.
function shortName(l) {
  if (l.key === 'blowIn' || l.key === 'batBlowIn') return `New blown-in insulation, ${(String(l.text).match(/R-\d+/) || [''])[0]}`.replace(/, $/, '');
  return SHORT[l.key] || l.text;
}

// A JPEG's pixel size from its SOF marker (the app's photos are JPEGs made
// by the phone's canvas). null when it can't tell.
function jpegSize(buf) {
  if (!buf || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

const MAX_PHOTO_WIDTH = 236;

// One photo on the findings page, sized to its own shape (no cropping, so
// the routine's red circles land where it put them). circles: [{x, y, r}],
// 0 to 1 of the photo's width, height and shorter side.
function photoBox(file, size, height, circles) {
  const aspect = size ? size.w / size.h : 4 / 3;
  let w = Math.round(height * aspect);
  let h = height;
  if (w > MAX_PHOTO_WIDTH) {
    w = MAX_PHOTO_WIDTH;
    h = Math.round(MAX_PHOTO_WIDTH / aspect);
  }
  const short = Math.min(w, h);
  return {
    src: `file://${file}`,
    w,
    h,
    circles: size ? (circles || []).map((c) => ({ cx: Math.round(c.x * w), cy: Math.round(c.y * h), r: Math.round(c.r * short) })) : [],
  };
}

function paymentText(p) {
  const after = p.steps.filter((s) => !/^Deposit/.test(s.when));
  return after.map((s) => (s.monthly ? `${s.when} of ${$(s.monthly[0])}` : `${$(s.amount)} ${s.when.toLowerCase()}`)).join(', then ');
}

// The template's data. photoFile(id) -> file path or null; photoSize(id)
// -> { w, h } or null.
function pdfModel(record, words, config, { photoFile, photoSize = () => null, signatureFile = null, testMode, today }) {
  const complete = record.options.complete;
  const essential = record.options.essential;
  const keyOf = (l) => `${l.scope}:${l.key}:${l.text}`;
  const inEssential = new Set(essential.lines.filter((l) => l.text).map(keyOf));
  // Same work at a lower grade in Essential (R-38 vs R-49 attic insulation).
  const essentialGrade = (l) => {
    const e = essential.lines.find((x) => x.text && x.scope === l.scope && x.key === l.key);
    return e && e.text !== l.text ? (String(e.text).match(/R-\d+/) || ['Basic'])[0] : null;
  };
  const extras = complete.lines.filter((l) => l.text && !inEssential.has(keyOf(l)));
  // A card holds about 12 lines next to a 3-line summary; the rest are on the side-by-side page.
  const MAX_HIGHLIGHTS = 12;
  // Over that, the longest service's smallest lines give way first, so
  // every service keeps its main lines on the card.
  const cardList = (o) => {
    let rows = o.key === 'complete' ? extras : o.lines.filter((l) => l.text);
    const total = rows.length;
    if (total <= MAX_HIGHLIGHTS) return { highlights: rows.map(shortName), more: null };
    while (rows.length > MAX_HIGHLIGHTS - 1) {
      const count = {};
      for (const l of rows) count[l.scope] = (count[l.scope] || 0) + 1;
      const big = Object.keys(count).sort((x, y) => count[y] - count[x])[0];
      const cheapest = rows.filter((l) => l.scope === big).sort((x, y) => x.amount - y.amount)[0];
      rows = rows.filter((l) => l !== cheapest);
    }
    return { highlights: rows.map(shortName), more: `${total - rows.length} more, all listed side by side on the next page` };
  };
  const options = [complete, essential].map((o) => ({
    name: o.name,
    rec: o.key === 'complete',
    total: $(o.total),
    years: o.warranty.years,
    credit: o.credit ? $(o.credit) : null,
    plusLabel: o.key === 'complete' ? 'Everything in Essential, plus:' : null,
    ...cardList(o),
    payments: o.payments.map((p) => ({ label: p.label, deposit: p.deposit ? $(p.deposit) : null, rest: paymentText(p) })),
  }));
  const compare = [];
  for (const sc of record.scopes) {
    if (record.scopes.length > 1) compare.push({ group: SCOPE_NAMES[sc] });
    for (const l of complete.lines.filter((x) => x.text && x.scope === sc)) compare.push({ text: l.text, e: inEssential.has(keyOf(l)), eText: essentialGrade(l) });
  }
  const problemCount = R.problems(record).length;
  const photoHeight = problemCount <= 2 ? 210 : problemCount <= 4 ? 170 : 140;
  const circles = words.circles || {};
  const findings = R.problems(record).map((p) => {
    const photos = p.photos.filter((id) => photoFile(id)).slice(0, MAX_PHOTOS).map((id) => photoBox(photoFile(id), photoSize(id), photoHeight, circles[id]));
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
    compactTable: compare.length > 18,
    tighterTable: compare.length > 28,
    essentialTotal: $(essential.total),
    completeTotal: $(complete.total),
    depositNote: deposits ? `A 25% deposit gets you on the schedule (jobs of $1,000 or more). ${startNote ? `Our ${startNote}; reserve your spot now.` : 'We schedule your crew as soon as it is in.'}` : null,
    findings,
    clear: record.checklist.filter((c) => c.status === 'clear').map((c) => c.label.toLowerCase()).join(', ') || null,
    unchecked: record.checklist.filter((c) => c.status === 'unknown').map((c) => c.label.toLowerCase()).join(', ') || null,
    homeownerHome: record.homeownerHome,
    years: complete.warranty.years,
    annualFee: $(complete.warranty.annualFee),
    hasEncapsulation: record.scopes.includes('encapsulation'),
    hasExclusion: record.scopes.includes('exclusion'),
    hasAttic: record.scopes.includes('attic'),
    hasBat: record.scopes.includes('bat'),
    corePlans: planCards(record.core?.plans || []),
    // What each service does and doesn't include (config.scopeOfWork).
    scopeServices: record.scopes.map((sc) => config.scopeOfWork.services[sc]).filter(Boolean),
    scopeGeneral: config.scopeOfWork.general,
    termsUrl: config.scopeOfWork.termsUrl,
    termsText: config.scopeOfWork.termsText,
    startNote,
    plural: days > 1,
    officePhone: config.officePhone,
    signed: signedModel(record, config, signatureFile),
  };
}

// Core plans quoted with the remediation: their own page, priced apart.
function planCards(plans) {
  if (!plans.length) return null;
  return {
    plural: plans.length > 1,
    cards: plans.map((p) => ({
      name: p.name + (p.variantLabel ? ` (${p.variantLabel})` : ''),
      initial: $(p.initial),
      every4Weeks: $(p.every4Weeks),
      covers: p.covers || [],
      savings: p.savings ? `Multi-plan price: 40% off the ${$(p.noContract)} no-contract fee, and ${$(p.fullEvery4Weeks - p.every4Weeks)} less every 4 weeks` : null,
    })),
  };
}

// Signed on site: the agreement page and the notice of cancellation.
function signedModel(record, config, signatureFile) {
  const sig = record.accepted?.signature;
  if (!sig || !signatureFile) return null;
  const o = record.options[record.accepted.option];
  const plan = o.payments.find((p) => p.key === record.accepted.plan);
  const seller = config.seller;
  const at = new Date(sig.signedAt);
  return {
    optionName: o.name,
    total: $(o.total),
    years: o.warranty.years,
    annualFee: $(o.warranty.annualFee),
    planLabel: plan.label,
    addedPlans: (record.core?.plans || []).filter((p) => (record.accepted.plans || []).includes(p.key)).map((p) => `${p.name}: ${$(p.initial)} to start (first 3 months), then ${$(p.every4Weeks)} every 4 weeks`),
    planSteps: plan.steps.map((st) => (st.monthly ? `${st.when}: ${st.monthly.map($).join(', ')}` : `${st.when}: ${$(st.amount)}`)),
    name: sig.name,
    date: R.fmtDate(sig.signedDate),
    time: at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }),
    cancelBy: R.fmtDate(sig.cancelBy),
    signatureUrl: `file://${signatureFile}`,
    repName: record.rep.name,
    sellerName: seller.name,
    termsText: config.scopeOfWork.termsText,
    sellerAddress: `${seller.street}, ${seller.city}, ${seller.state} ${seller.zip}`,
    copies: [{ copy: 'Keep this copy' }, { copy: 'Copy to send if you cancel' }],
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
  const photoSize = (id) => {
    const f = photoFile(id);
    return f ? jpegSize(fs.readFileSync(f)) : null;
  };
  const sigPath = path.resolve(path.join(dir, 'signature.png'));
  const signatureFile = record.accepted?.signature && fs.existsSync(sigPath) ? sigPath : null;
  if (record.accepted?.signature && !signatureFile) throw new Error('signed on site but $S/signature.png is missing: run collect.js again');
  const model = pdfModel(record, words, config, { photoFile, photoSize, signatureFile, testMode: config.testMode, today: record.sentDate });
  const html = renderString(fs.readFileSync(path.join(__dirname, 'templates', 'quote.html'), 'utf8'), [model]);
  const htmlPath = path.join(dir, 'quote.html');
  fs.writeFileSync(htmlPath, html);
  const chrome = await launch();
  try {
    const page = await chrome.open(htmlPath, { width: 816, height: 1056 });
    const pdf = await page.pdf();
    await page.close();
    const pages = pdfPageCount(pdf);
    if (pages > 10) throw new Error(`the quote PDF is ${pages} pages; shorten the findings`);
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

module.exports = { pdfModel, headline, paymentText, jpegSize, photoBox };
