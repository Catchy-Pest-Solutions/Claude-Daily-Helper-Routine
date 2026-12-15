const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const P = require('../lib/pricing');
const S = require('../lib/scope');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const book = config.pricing;

const crawl = { on: true, sections: [{ length: 30, width: 50 }], heightIn: 36, insulation: false, debris: 'none', vents: 8, piers: 8, trenchFt: 0, accessDoor: 'good' };
const house = { on: true, length: 58.5, width: 30, stories: '2', condition: 'standard', gableVents: 3, ridgeVentFt: 208 };

test('pricing.js has no ampersand (WordPress breaks the page script)', () => {
  assert.ok(!fs.readFileSync(path.join(__dirname, '..', 'lib', 'pricing.js'), 'utf8').includes('&'));
});

test('encapsulation: liner area, essential vs complete, rounding', () => {
  const q = P.quote({ encapsulation: crawl }, book);
  assert.ok(q.ok, q.errors.join());
  const m = q.metrics.encapsulation;
  assert.equal(m.floorSqft, 1500);
  assert.equal(m.perimeterFt, 160);
  assert.equal(m.wallSqft, 480);
  assert.equal(m.linerSqft, Math.ceil(1980 * 1.15));
  const e = q.options.essential;
  // liner 2277 x 2.25 = 5123.25 + vents 360 + dehumidifier 2500 = 7983.25 -> 7990
  assert.equal(e.work, 7990);
  assert.ok(e.lines.some((l) => l.key === 'treatment' && /Bora-Care with Mold-Care/.test(l.text)));
  const c = q.options.complete;
  // + walls 720 + sump 1500 + piers 320 = 10523.25 -> 10530
  assert.equal(c.work, 10530);
  assert.ok(c.lines.some((l) => l.key === 'sump'));
  assert.ok(!e.lines.some((l) => l.key === 'sump'));
});

test('encapsulation: tight crawl, minimum, trench, large dehumidifier', () => {
  const small = P.quote({ encapsulation: { on: true, sections: [{ length: 10, width: 10 }], heightIn: 18 } }, book);
  assert.ok(small.metrics.encapsulation.tight);
  assert.equal(small.options.essential.work, 5000);
  const big = P.quote({ encapsulation: { ...crawl, sections: [{ length: 40, width: 60 }], trenchFt: 20 } }, book);
  assert.ok(big.options.essential.lines.find((l) => l.key === 'dehumidifier').amount === 2900);
  const sump = big.options.complete.lines.find((l) => l.key === 'sump');
  assert.equal(sump.amount, 1500 + 20 * 20);
  assert.match(sump.text, /20 ft of drain trench/);
});

test('exclusion: essential is up to the windows, complete adds the roofline', () => {
  const q = P.quote({ exclusion: house }, book);
  const p = 2 * (58.5 + 30);
  assert.equal(q.options.essential.work, Math.ceil((p * 7) / 10) * 10);
  assert.equal(q.options.complete.work, Math.ceil((p * 7 + p * 8 * 1.5 + 3 * 75 + 208 * 4) / 10) * 10);
  assert.ok(!q.options.essential.lines.some((l) => l.key === 'upper' || l.key === 'ridgeVent'));
  assert.ok(q.options.complete.lines.every((l) => !/door sweep|one-way/i.test(l.text || '')));
});

test('exclusion minimum and small-job warranty, no deposit under $1,000', () => {
  const q = P.quote({ exclusion: { on: true, length: 10, width: 10, condition: 'light' } }, book);
  const e = q.options.essential;
  assert.equal(e.work, 350);
  assert.deepEqual(e.warranty, { years: 1, prepaid: 0, annualFee: 99, renewsAfterYears: 1 });
  assert.equal(e.total, 350);
  assert.equal(e.payments.length, 1);
  assert.equal(e.payments[0].deposit, 0);
});

test('foundation vents are left to the encapsulation when both are quoted', () => {
  const q = P.quote({ encapsulation: crawl, exclusion: { ...house, foundationVents: 8 } }, book);
  assert.ok(!q.options.essential.lines.some((l) => l.key === 'foundationVents'));
  const alone = P.quote({ exclusion: { ...house, foundationVents: 8 } }, book);
  assert.ok(alone.options.essential.lines.some((l) => l.key === 'foundationVents'));
});

test('warranty: 10% capped at $299, 4 years built in', () => {
  assert.deepEqual(P.warrantyFor(8000, book.warranty), { years: 5, prepaid: 1196, annualFee: 299, renewsAfterYears: 5 });
  assert.deepEqual(P.warrantyFor(1500, book.warranty), { years: 5, prepaid: 600, annualFee: 150, renewsAfterYears: 5 });
});

test('credit: 90-day payments, capped at 10%, only $1,000+ jobs', () => {
  assert.equal(P.creditFor(8000, 9196, 447, book.credit), 447);
  assert.equal(P.creditFor(1200, 1680, 447, book.credit), 168);
  assert.equal(P.creditFor(900, 900, 447, book.credit), 0);
});

test('payments: 25% deposit; monthly plan adds up', () => {
  const q = P.quote({ encapsulation: crawl }, book, { creditAvailable: 300 });
  const o = q.options.complete;
  assert.equal(o.credit, 300);
  assert.equal(o.total, o.work + o.warranty.prepaid - 300);
  for (const plan of o.payments) {
    assert.equal(plan.deposit, Math.ceil(o.total * 0.25));
    assert.equal(plan.steps.reduce((t, s) => t + s.amount, 0), o.total);
  }
  const monthly = o.payments.find((p) => p.key === 'monthly');
  const last = monthly.steps[2];
  assert.equal(last.monthly.length, 3);
  assert.equal(last.monthly.reduce((a, b) => a + b, 0), last.amount);
  assert.equal(monthly.steps[1].amount, Math.round(o.total * 0.5));
});

test('rep scopes: Steve H can only quote encapsulation', () => {
  const q = P.quote({ encapsulation: crawl, exclusion: house }, book, { scopes: ['encapsulation'] });
  assert.deepEqual(q.scopes, ['encapsulation']);
  const none = P.quote({ exclusion: house }, book, { scopes: ['encapsulation'] });
  assert.equal(none.ok, false);
});

test('missing measurements are errors', () => {
  const q = P.quote({ encapsulation: { on: true, sections: [{}] } }, book);
  assert.equal(q.ok, false);
  assert.ok(q.errors.some((e) => /length and width/.test(e)));
});

function sampleRecord() {
  const inputs = { encapsulation: { ...crawl, insulation: true, debris: 'some', trenchFt: 12, drain: 'sump' }, exclusion: house, hazards: ['Steep pitch'], ladder: '32' };
  const q = P.quote(inputs, book);
  return {
    quoteId: 'RQ-19696-261215-AB12',
    sentDate: '2026-12-15',
    validUntil: '2027-03-15',
    rep: { name: 'Joey J' },
    scopes: q.scopes,
    metrics: q.metrics,
    options: q.options,
    inputs,
    checklist: [
      { key: 'moisture', label: 'Moisture in the crawl space', status: 'problem', reading: 24, note: 'joists by the water heater' },
      { key: 'termites', label: 'Signs of termites', status: 'clear' },
    ],
    notes: 'Dog in the back yard',
    photosUrl: 'https://drive.google.com/x',
  };
}

test('quote text lists both options and the findings', () => {
  const t = S.quoteText(sampleRecord());
  assert.match(t, /OPTION 1: ESSENTIAL PROTECTION \$/);
  assert.match(t, /OPTION 2: COMPLETE PROTECTION \$/);
  assert.match(t, /Moisture in the crawl space \(24%\): joists by the water heater/);
  assert.doesNotMatch(t, /Signs of termites/);
});

test('work order: complete has sump and roofline, essential does not', () => {
  const r = sampleRecord();
  const c = S.workOrder(r, 'complete', 'monthly', { soldDate: '2026-12-20', soldBy: 'Joey J' });
  assert.match(c, /WORK ORDER: COMPLETE PROTECTION/);
  assert.match(c, /dig 12 ft of drain trench/);
  assert.match(c, /sump pump/i);
  assert.match(c, /Windows up to the roof/);
  assert.match(c, /Monthly plan/);
  assert.match(c, /SAFETY: 32 ft ladder, Steep pitch/);
  const e = S.workOrder(r, 'essential', 'completion');
  assert.doesNotMatch(e, /sump pump/i);
  assert.doesNotMatch(e, /Windows up to the roof/);
  assert.match(e, /old insulation/);
});

// ---------- the routine's record, words, messages, sold plan ----------

const R = require('../lib/record');
const { pdfModel } = require('../render');
const { build } = require('../build');

function submissionFor(inputs, { credit = 177, rep = 'joey' } = {}) {
  const q = P.quote(inputs, book, { creditAvailable: credit, scopes: config.reps.find((r) => r.id === rep).scopes });
  return {
    draftId: 'abcd1234efgh5678',
    rep,
    customerId: '19696',
    home: true,
    notes: 'Dog in the yard.',
    checklist: [
      { key: 'moisture', status: 'problem', reading: '26', note: 'wet framing', photos: ['p1', 'p2'] },
      { key: 'mold', status: 'clear', photos: [] },
      { key: 'termites', status: 'problem', note: 'mud tubes on a pier', photos: ['p3'] },
      { key: 'woodDamage', status: 'unknown', note: 'no access', photos: [] },
    ],
    inputs,
    shown: { version: book.version, creditAvailable: credit, essential: q.options.essential.total, complete: q.options.complete.total },
  };
}
const customer = { customerId: '19696', name: 'Sam Sample', first: 'Sam', address: '12 Example Rd, Asheville, NC', plans: ['TermiteShield Liquid Barrier'] };
const NOW = Date.parse('2026-12-15T15:00:00Z');

test('record: built from the submission, plans cover termites, calls scheduled', () => {
  const r = R.buildRecord({ submission: submissionFor({ encapsulation: crawl }), config, customer, now: NOW });
  assert.equal(r.quoteId, 'RQ-19696-1215-ABCD');
  assert.equal(r.validUntil, '2027-03-15');
  assert.deepEqual(r.calls, ['2026-12-15', '2026-12-18', '2027-01-05']);
  assert.equal(r.checklist.find((c) => c.key === 'termites').coveredBy, 'TermiteShield');
  assert.equal(R.problems(r).length, 2);
});

test('record: refuses a price the routine does not agree with, or an old price book', () => {
  const sub = submissionFor({ encapsulation: crawl });
  assert.throws(() => R.buildRecord({ submission: { ...sub, shown: { ...sub.shown, complete: sub.shown.complete - 10 } }, config, customer, now: NOW }), /complete came to/);
  assert.throws(() => R.buildRecord({ submission: { ...sub, shown: { ...sub.shown, version: 'old' } }, config, customer, now: NOW }), /price book/);
});

test('words: every problem needs a sentence; no prices, AI or scare words', () => {
  const r = R.buildRecord({ submission: submissionFor({ encapsulation: crawl }), config, customer, now: NOW });
  const ok = { summary: 'Your crawl space is damp: the framing read 26% moisture. Sealing and drying it out fixes that.', findings: { moisture: 'The framing read 26%.', termites: 'We saw mud tubes on one pier.' } };
  assert.deepEqual(R.checkWords(ok, r), []);
  assert.ok(R.checkWords({ ...ok, findings: { moisture: 'x' } }, r).some((e) => /termites: missing/.test(e)));
  assert.ok(R.checkWords({ ...ok, summary: `${ok.summary} It costs $5,000 and is totally safe.` }, r).length >= 2);
});

test('messages: text names both prices and the rep; no monthly talk under $1,000', () => {
  const r = R.buildRecord({ submission: submissionFor({ encapsulation: crawl }), config, customer, now: NOW });
  const m = R.messages(r, { pdf: 'https://x/pdf', memo: null }, config);
  assert.match(m.text, /Hi Sam, this is Joey/);
  assert.match(m.text, new RegExp(P.dollars(r.options.complete.total).replace('$', '\\$')));
  assert.match(m.email.paragraphs.join(' '), /monthly plan/);
  const small = R.buildRecord({ submission: submissionFor({ exclusion: { on: true, length: 10, width: 10, condition: 'light' } }), config, customer, now: NOW });
  assert.doesNotMatch(R.messages(small, { pdf: 'x', memo: null }, config).email.paragraphs.join(' '), /monthly/);
});

test('sold plan: encapsulation waits for March 1, one appointment per crew day, price on the last', () => {
  const r = R.buildRecord({ submission: submissionFor({ encapsulation: crawl, exclusion: house }), config, customer, now: NOW });
  const plan = R.soldPlan(r, 'complete', 'monthly', config, { today: '2026-12-15', soldBy: 'Joey J' });
  assert.equal(plan.start, '2027-03-01');
  assert.equal(plan.appointments.length, plan.days);
  assert.equal(plan.appointments.reduce((a, x) => a + x.price, 0), r.options.complete.total);
  assert.equal(plan.appointments.at(-1).price, r.options.complete.total);
  assert.ok(plan.appointments.every((a) => ![0, 6].includes(new Date(`${a.date}T12:00:00Z`).getUTCDay())));
  assert.match(plan.task.description, /Collect the \$[\d,]+ deposit/);
  const exc = R.buildRecord({ submission: submissionFor({ exclusion: house }), config, customer, now: NOW });
  assert.equal(R.soldPlan(exc, 'essential', 'completion', config, { today: '2026-12-15', soldBy: 'x' }).start, '2027-01-04');
  assert.throws(() => R.soldPlan(R.buildRecord({ submission: submissionFor({ exclusion: { on: true, length: 10, width: 10, condition: 'light' } }), config, customer, now: NOW }), 'essential', 'monthly', config, { today: '2026-12-15', soldBy: 'x' }), /isn't offered/);
});

test('Briostack instructions stay within 255 characters', () => {
  const r = R.buildRecord({ submission: { ...submissionFor({ encapsulation: crawl, exclusion: house }), notes: 'x'.repeat(400) }, config, customer: { ...customer, name: 'A Very Long Customer Name '.repeat(4) }, now: NOW });
  r.inputs.hazards = ['Steep pitch', 'Power lines', 'Brittle shingles', 'Tight crawl', 'Wasps or bees', 'Dog in the yard', 'Bring a respirator'];
  r.inputs.ladder = '32';
  const plan = R.soldPlan(r, 'complete', 'monthly', config, { today: '2026-12-15', soldBy: 'Joey J' });
  assert.ok(S.quoteSummary(r).length <= 255);
  assert.ok(S.soldSummary(r, 'complete', 'monthly', plan).length <= 255);
});

test('PDF model: Essential lists its items, Complete lists only its extras, comparison covers all', () => {
  const r = R.buildRecord({ submission: submissionFor({ encapsulation: crawl, exclusion: house }), config, customer, now: NOW });
  const words = { summary: 'Summary sentence long enough to pass the check, about the crawl space.', findings: { moisture: 'Damp framing.', termites: 'Mud tubes.' } };
  const m = pdfModel(r, words, config, { photoFile: (id) => `/p/${id}.jpg`, testMode: false, today: '2026-12-15' });
  const [complete, essential] = m.options;
  assert.ok(complete.rec);
  assert.ok(complete.highlights.includes('Sump pump and drainage'));
  assert.ok(!complete.highlights.includes('Bora-Care with Mold-Care'));
  assert.ok(essential.highlights.includes('Bora-Care with Mold-Care'));
  assert.equal(m.compare.filter((c) => c.text).length, r.options.complete.lines.filter((l) => l.text).length);
  assert.equal(m.findings.find((f) => f.label === 'Signs of termites').coveredBy, 'TermiteShield');
  assert.match(m.depositNote, /March 1, 2027/);
});

test('build: the WordPress page has the price book and no ampersand', () => {
  const { page, version } = build({ url: 'https://script.google.com/macros/s/TEST/exec' });
  assert.equal(version, book.version);
  assert.ok(!page.includes(String.fromCharCode(38)));
  assert.ok(page.includes('window.CPSPricing') || page.includes('CPSPricing'));
  assert.ok(page.includes('"version":"' + book.version + '"'));
  assert.ok(!/@@[A-Z_]+@@/.test(page));
});

test('relay: REPS match config.json reps', () => {
  const gs = fs.readFileSync(path.join(__dirname, '..', 'relay', 'Code.gs'), 'utf8');
  for (const r of config.reps) {
    const m = new RegExp(`${r.id}: \\{ id: '${r.id}', name: '${r.name}', first: '${r.first}', employeeId: '${r.employeeId}', scopes: \\[([^\\]]*)\\]`).exec(gs);
    assert.ok(m, `rep ${r.id} missing or different in Code.gs`);
    assert.deepEqual(m[1].split(',').map((s) => s.trim().replace(/'/g, '')), r.scopes);
  }
});
