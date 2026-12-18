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
  // liner 2277 x 2.60 = 5920.20 + vents 360 + dehumidifier 2500 = 8780.20 -> 8790
  assert.equal(e.work, 8790);
  assert.ok(e.lines.some((l) => l.key === 'treatment' && /Bora-Care with Mold-Care/.test(l.text)));
  const c = q.options.complete;
  // + walls 720 + sump 1500 + piers 320 = 11320.20 -> 11330
  assert.equal(c.work, 11330);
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

test('exclusion: roof safety on Complete for steep and metal roofs; vent guards or new vents', () => {
  const metal = P.quote({ exclusion: { ...house, roof: 'metal', foundationVents: 4, replaceVents: 2 } }, book);
  const roof = metal.options.complete.lines.find((l) => l.key === 'roof');
  assert.equal(roof.amount, 300);
  assert.match(roof.text, /metal roof/);
  assert.ok(!metal.options.essential.lines.some((l) => l.key === 'roof'));
  assert.equal(P.quote({ exclusion: { ...house, roof: 'steep' } }, book).options.complete.lines.find((l) => l.key === 'roof').amount, 200);
  assert.ok(!P.quote({ exclusion: { ...house, roof: 'shingle' } }, book).options.complete.lines.some((l) => l.key === 'roof'));
  assert.equal(P.quote({ exclusion: { ...house, roof: 'shingle', steepRoof: true } }, book).options.complete.lines.find((l) => l.key === 'roof').amount, 200);
  const steepMetal = P.quote({ exclusion: { ...house, roof: 'metal', steepRoof: true } }, book).options.complete.lines.find((l) => l.key === 'roof');
  assert.equal(steepMetal.amount, 500);
  assert.match(steepMetal.text, /steep metal roof/);
  const e = metal.options.essential.lines;
  assert.match(e.find((l) => l.key === 'foundationVents').text, /steel vent guards \(4\)/);
  assert.equal(e.find((l) => l.key === 'replaceVents').amount, 190);
  const both = P.quote({ encapsulation: crawl, exclusion: { ...house, foundationVents: 4, replaceVents: 2 } }, book);
  assert.ok(!both.options.essential.lines.some((l) => l.key === 'replaceVents' || l.key === 'foundationVents'));
});

test('foundation vents are left to the encapsulation when both are quoted', () => {
  const q = P.quote({ encapsulation: crawl, exclusion: { ...house, foundationVents: 8 } }, book);
  assert.ok(!q.options.essential.lines.some((l) => l.key === 'foundationVents'));
  const alone = P.quote({ exclusion: { ...house, foundationVents: 8 } }, book);
  assert.ok(alone.options.essential.lines.some((l) => l.key === 'foundationVents'));
});

test('warranty: 10% ending in 9, $99 to $299, 4 years built in', () => {
  assert.deepEqual(P.warrantyFor(8000, book.warranty), { years: 5, prepaid: 1196, annualFee: 299, renewsAfterYears: 5 });
  assert.deepEqual(P.warrantyFor(1500, book.warranty), { years: 5, prepaid: 596, annualFee: 149, renewsAfterYears: 5 });
  assert.equal(P.warrantyFor(2160, book.warranty).annualFee, 219);
  assert.equal(P.warrantyFor(1000, book.warranty).annualFee, 99);
  assert.deepEqual(P.warrantyFor(600, book.warranty), { years: 1, prepaid: 0, annualFee: 99, renewsAfterYears: 1 });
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
  // Three equal monthly payments (Briostack payment plans); the odd dollars go at completion.
  assert.equal(last.monthly.length, 3);
  assert.equal(new Set(last.monthly).size, 1);
  assert.equal(last.monthly.reduce((a, b) => a + b, 0), last.amount);
  assert.ok(Math.abs(monthly.steps[1].amount - o.total * 0.5) <= 3);
  for (const total of [1001, 4567, 18009, 9999]) {
    const plan = P.paymentsFor(total, total, book).find((p) => p.key === 'monthly');
    assert.equal(new Set(plan.steps[2].monthly).size, 1, String(total));
    assert.equal(plan.steps.reduce((t, s) => t + s.amount, 0), total);
  }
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

// Daniel's link quotes every service (Dec 18: no other rep quotes both encapsulation and exclusion).
// asked: every service and plan the customer asked for (both boxes), so the
// guard rail passes; the guard rail test passes its own.
const ALL_ASKED = Object.fromEntries(['encapsulation', 'exclusion', 'bat', 'attic', 'signature', 'critter', 'termite'].map((k) => [k, { asked: true, confirmed: true }]));
function submissionFor(inputs, { credit = 177, rep = 'daniel', asked = ALL_ASKED } = {}) {
  const q = P.quote(inputs, book, { creditAvailable: credit, scopes: config.reps.find((r) => r.id === rep).scopes, plans: customer.plans });
  return {
    asked,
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
    shown: { version: book.version, creditAvailable: credit, essential: q.options.essential.total, complete: q.options.complete.total, plans: q.core.plans.map((x) => ({ key: x.key, initial: x.initial, every4Weeks: x.every4Weeks })) },
  };
}
const customer = { customerId: '19696', name: 'Sam Sample', first: 'Sam', address: '12 Example Rd, Asheville, NC', plans: ['TermiteShield Liquid Barrier'] };
const NOW = Date.parse('2026-12-15T15:00:00Z');

test('record: built from the submission, plans cover termites, calls scheduled', () => {
  const r = R.buildRecord({ submission: submissionFor({ encapsulation: crawl }), config, customer, now: NOW });
  assert.equal(r.quoteId, 'RQ-19696-1215-ABCD');
  assert.equal(r.validUntil, '2027-03-15');
  assert.deepEqual(r.calls, ['2026-12-15', '2026-12-18']);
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
  const r = R.buildRecord({ submission: submissionFor({ encapsulation: crawl }, { rep: 'steve' }), config, customer, now: NOW });
  const m = R.messages(r, { pdf: 'https://x/pdf', memo: null }, config);
  assert.match(m.text, /Hi Sam, this is Steve/);
  assert.match(m.text, new RegExp(P.dollars(r.options.complete.total).replace('$', '\\$')));
  assert.match(m.email.paragraphs.join(' '), /monthly plan/);
  const small = R.buildRecord({ submission: submissionFor({ exclusion: { on: true, length: 10, width: 10, condition: 'light' } }, { rep: 'joey' }), config, customer, now: NOW });
  assert.doesNotMatch(R.messages(small, { pdf: 'x', memo: null }, config).email.paragraphs.join(' '), /monthly/);
});

test('sold plan: encapsulation waits for March 1, one appointment per crew day, price on day 1', () => {
  const r = R.buildRecord({ submission: submissionFor({ encapsulation: crawl, exclusion: house }), config, customer, now: NOW });
  const plan = R.soldPlan(r, 'complete', 'monthly', config, { today: '2026-12-15', soldBy: 'Joey J' });
  assert.equal(plan.start, '2027-03-01');
  assert.equal(plan.appointments.length, plan.days);
  assert.equal(plan.appointments.reduce((a, x) => a + x.price, 0), r.options.complete.total);
  assert.equal(plan.appointments[0].price, r.options.complete.total);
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

test('words: red circles only on problem photos, inside the photo, one or two', () => {
  const r = R.buildRecord({ submission: submissionFor({ encapsulation: crawl }), config, customer, now: NOW });
  const words = { summary: 'Summary sentence long enough to pass the check, about the crawl space.', findings: { moisture: 'Damp framing.', termites: 'Mud tubes.' } };
  assert.deepEqual(R.checkWords({ ...words, circles: { p1: [{ x: 0.4, y: 0.6, r: 0.12 }] } }, r), []);
  assert.match(R.checkWords({ ...words, circles: { nope: [{ x: 0.4, y: 0.6, r: 0.12 }] } }, r).join(), /not a photo of a problem/);
  assert.match(R.checkWords({ ...words, circles: { p1: [{ x: 1.4, y: 0.6, r: 0.12 }] } }, r).join(), /0 to 1/);
  assert.match(R.checkWords({ ...words, circles: { p1: [] } }, r).join(), /one or two/);
});

test('PDF photos keep their shape and the circles land in place', () => {
  const { photoBox, jpegSize } = require('../render');
  const wide = photoBox('/p/a.jpg', { w: 1600, h: 1200 }, 210, [{ x: 0.5, y: 0.25, r: 0.1 }]);
  assert.deepEqual([wide.w, wide.h], [236, 177]);
  assert.deepEqual(wide.circles, [{ cx: 118, cy: 44, r: 18 }]);
  const tall = photoBox('/p/b.jpg', { w: 1200, h: 1600 }, 210, []);
  assert.deepEqual([tall.w, tall.h], [158, 210]);
  assert.deepEqual(photoBox('/p/c.jpg', null, 210, [{ x: 0.5, y: 0.5, r: 0.1 }]).circles, []);
  // a minimal JPEG header: SOI, APP0 (len 16), SOF0 with 480 x 640
  const app0 = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14)]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(jpegSize(Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof])), { w: 640, h: 480 });
  assert.equal(jpegSize(Buffer.from('not a jpeg')), null);
});

test('sold on site: the choice is checked, the customer gets a thank-you, not a pitch', () => {
  const sub = { ...submissionFor({ encapsulation: crawl, exclusion: house }), accepted: { option: 'complete', plan: 'monthly', at: '2026-12-16T15:00:00Z' } };
  const r = R.buildRecord({ submission: sub, config, customer, now: NOW });
  assert.deepEqual(r.accepted, { option: 'complete', plan: 'monthly', plans: [], at: '2026-12-16T15:00:00Z', signature: null });
  const m = R.messages(r, { pdf: 'https://x', memo: null }, config);
  assert.match(m.text, /Thank you for choosing Complete Protection/);
  assert.doesNotMatch(m.text, /Two options/);
  assert.match(m.slack, /Sold on site/);
  assert.equal(R.buildRecord({ submission: submissionFor({ encapsulation: crawl }), config, customer, now: NOW }).accepted, null);
  const small = { ...submissionFor({ exclusion: { on: true, length: 10, width: 10, condition: 'light' } }), accepted: { option: 'essential', plan: 'monthly' } };
  assert.throws(() => R.buildRecord({ submission: small, config, customer, now: NOW }), /aren't offered/);
});

test('summaries: scope detail for the crew, the office task without the work order', () => {
  const r = R.buildRecord({ submission: submissionFor({ encapsulation: crawl, exclusion: { ...house, roof: 'metal' } }), config, customer, now: NOW });
  const plan = R.soldPlan(r, 'complete', 'monthly', config, { today: '2026-12-15', soldBy: 'Joey J' });
  const sold = S.soldSummary(r, 'complete', 'monthly', plan);
  assert.ok(sold.length <= 255);
  assert.match(sold, /ENCAP: 2,277sf 20mil liner/);
  assert.match(sold, /EXCL: /);
  assert.match(sold, /METAL roof/);
  const ess = R.soldPlan(R.buildRecord({ submission: submissionFor({ encapsulation: crawl }), config, customer, now: NOW }), 'essential', 'completion', config, { today: '2026-12-15', soldBy: 'x' });
  assert.match(S.soldSummary(R.buildRecord({ submission: submissionFor({ encapsulation: crawl }), config, customer, now: NOW }), 'essential', 'completion', ess), /seal 8 vents, AprilAire E070\./);
  assert.ok(S.quoteSummary(r).length <= 255);
  assert.doesNotMatch(plan.task.description, /WORK ORDER/);
  assert.match(plan.task.description, /route message/);
  const wo = S.workOrder(r, 'complete', 'monthly', { soldDate: '2026-12-15' });
  assert.match(wo, /HAZARD: METAL roof/);
  assert.doesNotMatch(S.workOrder(r, 'essential', 'monthly', { soldDate: '2026-12-15' }), /HAZARD/);
});

test('office task: unassigned when live, Daniel in test mode', () => {
  const out = require('../lib/outbound');
  const r = R.buildRecord({ submission: submissionFor({ exclusion: house }), config, customer, now: NOW });
  const plan = R.soldPlan(r, 'essential', 'completion', config, { today: '2026-12-15', soldBy: 'Joey J' });
  assert.ok(!('employeeId' in out.officeTask(r, plan, { ...config, testMode: false }, NOW)));
  assert.equal(out.officeTask(r, plan, { ...config, testMode: true }, NOW).employeeId, config.briostack.officeTask.testEmployeeId);
});

test('signed on site: cancel deadline, signed copy, no e-signature, no work before the deadline', () => {
  assert.equal(R.cancelDeadline('2026-12-16'), '2026-12-21'); // Wed -> Thu, Fri, Mon
  assert.equal(R.cancelDeadline('2026-12-23'), '2026-12-30'); // skips the office's Christmas Eve and Day and the weekend
  const sig = { fileId: 'sig1', name: 'Sam Sample', signedAt: '2026-12-16T15:30:00Z' };
  const sub = { ...submissionFor({ exclusion: house }), accepted: { option: 'essential', plan: 'completion', signature: sig } };
  const r = R.buildRecord({ submission: sub, config, customer, now: Date.parse('2026-12-16T15:40:00Z') });
  assert.deepEqual(r.accepted.signature, { ...sig, signedDate: '2026-12-16', cancelBy: '2026-12-21' });
  const m = R.messages(r, { pdf: 'https://x', memo: null }, config);
  assert.match(m.text, /your signed agreement/);
  assert.match(m.email.paragraphs.join(' '), /cancel through December 21, 2026/);
  assert.doesNotMatch(m.email.paragraphs.join(' '), /sign electronically/);
  assert.match(m.slack, /Signed on site by Sam Sample/);
  // Exclusion jobs can start Jan 4, already after the deadline; a later sale moves the start.
  const plan = R.soldPlan(r, 'essential', 'completion', config, { today: '2026-12-16', soldBy: 'Joey J' });
  assert.match(plan.task.description, /SIGNED ON SITE by Sam Sample/);
  assert.match(plan.task.description, /No e-signature needed/);
  const late = R.buildRecord({ submission: { ...sub, accepted: { ...sub.accepted, signature: { ...sig, signedAt: '2027-02-03T15:00:00Z' } } }, config, customer, now: Date.parse('2027-02-03T15:10:00Z') });
  assert.equal(R.soldPlan(late, 'essential', 'completion', config, { today: '2027-02-03', soldBy: 'x' }).start, '2027-02-09');
  // Not signed: the office task says to send the e-signature, with the price and plan.
  const unsigned = R.soldPlan(R.buildRecord({ submission: submissionFor({ exclusion: house }), config, customer, now: NOW }), 'complete', 'monthly', config, { today: '2026-12-16', soldBy: 'Joey J' });
  assert.match(unsigned.task.description, /send the service agreement for e-signature now, with Complete Protection, \$[\d,]+, the monthly plan/);
  assert.match(unsigned.task.description, /2\. Collect the \$[\d,]+ deposit/);
  assert.throws(() => R.buildRecord({ submission: { ...sub, accepted: { ...sub.accepted, signature: { fileId: 'x', name: ' ' } } }, config, customer, now: NOW }), /no name/);
});

test('PDF: signed on site adds the agreement and the notice of cancellation', () => {
  const sub = { ...submissionFor({ exclusion: house }), accepted: { option: 'complete', plan: 'monthly', signature: { fileId: 'sig1', name: 'Sam Sample', signedAt: '2026-12-16T15:30:00Z' } } };
  const r = R.buildRecord({ submission: sub, config, customer, now: Date.parse('2026-12-16T15:40:00Z') });
  const words = { summary: 'Summary sentence long enough to pass the check, about the house.', findings: { moisture: 'Damp framing.', termites: 'Mud tubes.' } };
  const m = pdfModel(r, words, config, { photoFile: () => null, signatureFile: '/s/signature.png', testMode: false, today: '2026-12-16' });
  assert.equal(m.signed.name, 'Sam Sample');
  assert.equal(m.signed.cancelBy, 'December 21, 2026');
  assert.match(m.signed.sellerAddress, /Hendersonville Rd/);
  assert.equal(m.signed.copies.length, 2);
  assert.equal(pdfModel(R.buildRecord({ submission: submissionFor({ exclusion: house }), config, customer, now: NOW }), words, config, { photoFile: () => null, testMode: false, today: '2026-12-15' }).signed, null);
});

test('work order: a steep metal roof is one hazard line with both', () => {
  const r = R.buildRecord({ submission: submissionFor({ exclusion: { ...house, roof: 'metal', steepRoof: true } }), config, customer, now: NOW });
  assert.match(S.workOrder(r, 'complete', 'completion', { soldDate: '2026-12-16' }), /HAZARD: STEEP METAL roof \(slick/);
  const plan = R.soldPlan(r, 'complete', 'completion', config, { today: '2026-12-16', soldBy: 'x' });
  assert.match(S.soldSummary(r, 'complete', 'completion', plan), /STEEP METAL roof, harness/);
});

test('record: follow-up reminder lands on a business day', () => {
  // Fri Dec 18 + 3 = Mon Dec 21; Tue Dec 22 + 3 = Fri Dec 25 (Christmas) -> Mon Dec 28.
  assert.deepEqual(R.followUpDays('2026-12-18', [0, 3]), ['2026-12-18', '2026-12-21']);
  assert.deepEqual(R.followUpDays('2026-12-22', [0, 3]), ['2026-12-22', '2026-12-28']);
});

test('pricing: attic insulation, Essential R-38 and Complete R-49 with air sealing and hatch', () => {
  const q = P.quote({ attic: { on: true, sqft: 1500 } }, book, {});
  assert.ok(q.ok, q.errors.join(' '));
  assert.equal(q.options.essential.work, 6150); // 1500 x (1.75 + 0.50 + 1.85)
  assert.equal(q.options.complete.work, 8800); // 1500 x (1.75 + 0.50 + 1.00 + 2.35) + 395, rounded up
  assert.match(q.options.complete.lines.map((l) => l.text).join('|'), /R-49 \(1,500 sq ft\)/);
  const small = P.quote({ attic: { on: true, sqft: 300, removeOld: false } }, book, {});
  assert.equal(small.options.essential.work, 2500); // the minimum
  assert.ok(!small.options.essential.lines.some((l) => l.key === 'removal'));
  assert.match(P.quote({ attic: { on: true } }, book, {}).errors.join(' '), /attic floor size/);
  assert.equal(P.quote({ attic: { on: true, sqft: 1500 } }, book, { scopes: ['encapsulation'] }).ok, false);
});

test('pricing: core plans at 2027 prices, buy one get any other 40% off the no-contract price, critter kinds, termite S/M/L', () => {
  const none = P.corePlans({ signature: true, critter: true, termite: true, homeSize: 'M' }, book, { plans: [] });
  const by = (r, k) => r.plans.find((p) => p.key === k);
  // No plan yet: the priciest (TermiteShield M, $697 on 12 months) is full price, the rest 40% off no-contract.
  assert.deepEqual([by(none, 'termite').initial, by(none, 'termite').every4Weeks, by(none, 'termite').added], [697, 29, false]);
  assert.deepEqual([by(none, 'signature').initial, by(none, 'signature').every4Weeks, by(none, 'signature').savings], [208, 44, 139]);
  assert.deepEqual([by(none, 'critter').initial, by(none, 'critter').every4Weeks, by(none, 'critter').variant], [238, 34, 'small']);
  const alone = P.corePlans({ signature: true }, book, { plans: [] });
  assert.deepEqual([by(alone, 'signature').initial, by(alone, 'signature').every4Weeks, by(alone, 'signature').added], [297, 59, false]);
  assert.equal(by(P.corePlans({ critter: true, critterKind: 'wildlife' }, book, { plans: [] }), 'critter').initial, 447);
  // Already on a plan: every added plan gets the added price; the plan they have isn't offered.
  const has = P.corePlans({ signature: true, critter: true, critterKind: 'wildlife' }, book, { plans: ['HomeShield - Signature Pest Control'] });
  assert.equal(has.available.signature, false);
  assert.deepEqual(has.plans.map((p) => [p.key, p.initial, p.every4Weeks, p.noContract]), [['critter', 298, 34, 497]]);
  assert.deepEqual(P.corePlans({ signature: true }, book, { plans: ['Catchy Club'] }).plans, []);
  assert.deepEqual(['S', 'M', 'L'].map((v) => by(P.corePlans({ termite: true, homeSize: v }, book, {}), 'termite').initial), [597, 697, 797]);
  assert.deepEqual(['S', 'M', 'L'].map((v) => by(P.corePlans({ termite: true, homeSize: v }, book, { plans: ['Signature Pest'] }), 'termite').initial), [388, 448, 508]);
  assert.match(P.corePlans({ termite: true }, book, {}).errors.join(' '), /tap the home size \(S, M or L\).*custom quote/);
  // Plans aren't part of the remediation price.
  const q = P.quote({ attic: { on: true, sqft: 1500 }, core: { signature: true } }, book, { plans: [] });
  assert.equal(q.options.essential.work, 6150);
  assert.equal(q.core.plans[0].initial, 297);
});

test('record: attic and core plans, the plans the rep showed, sold on site with a plan', () => {
  const plain = { ...customer, plans: [] };
  const inputs = { attic: { on: true, sqft: 1500 }, core: { signature: true, critter: true } };
  const q = P.quote(inputs, book, { creditAvailable: 0, scopes: config.reps.find((x) => x.id === 'daniel').scopes, plans: [] });
  const sub = { ...submissionFor(inputs, { credit: 0 }), shown: { version: book.version, creditAvailable: 0, essential: q.options.essential.total, complete: q.options.complete.total, plans: q.core.plans.map((x) => ({ key: x.key, initial: x.initial, every4Weeks: x.every4Weeks })) } };
  const r = R.buildRecord({ submission: { ...sub, accepted: { option: 'complete', plan: 'completion', plans: ['critter', 'bogus'] } }, config, customer: plain, now: NOW });
  assert.deepEqual(r.scopes, ['attic']);
  assert.deepEqual(r.core.plans.map((p) => [p.key, p.initial]), [['signature', 208], ['critter', 347]]);
  assert.deepEqual(r.accepted.plans, ['critter']);
  assert.throws(() => R.buildRecord({ submission: { ...sub, shown: { ...sub.shown, plans: [] } }, config, customer: plain, now: NOW }), /core plans came to/);
  const m = R.messages(r, { pdf: 'https://x/pdf' }, config);
  assert.match(m.text, /attic insulation/);
  assert.match(m.text, /adding HomeShield - Critter Control/);
  const plan = R.soldPlan(r, 'complete', 'completion', config, { today: '2026-12-16', soldBy: 'Joey J' });
  assert.match(plan.task.description, /4\. Add HomeShield - Critter Control \(Small rodents\) on a 12-month agreement: \$347 to start/);
  assert.match(plan.instructions, /ATTIC INSULATION: 1,500 sq ft of attic floor, R-49/);
  assert.match(plan.instructions, /Air seal the top plates/);
  assert.match(plan.instructions, /CORE PLANS ALSO SOLD/);
  const unsold = R.buildRecord({ submission: sub, config, customer: plain, now: NOW });
  const mm = R.messages(unsold, { pdf: 'https://x/pdf' }, config);
  assert.match(mm.text, /pricing for HomeShield - Signature Pest Control and HomeShield - Critter Control/);
  assert.match(mm.email.paragraphs.join(' '), /Signature Pest Control \(\$208 to start, then \$44 every 4 weeks\)/);
  assert.ok(S.quoteSummary(unsold).length <= 255);
  assert.match(S.quoteSummary(unsold), /ATTIC/);
});

test('pricing: bats are always the whole-home exclusion, plus tubes, nesting sites and the return visit', () => {
  const x = { on: true, length: 50, width: 30, stories: '1', condition: 'standard', roof: 'metal' };
  const q = P.quote({ exclusion: x, bat: { on: true, tubes: 3, nestingSites: 1, atticSqft: 1500 } }, book, {});
  assert.ok(q.ok, q.errors.join(' '));
  assert.deepEqual(q.scopes, ['exclusion', 'bat']);
  const keys = (o) => q.options[o].lines.map((l) => `${l.scope}:${l.key}`);
  // Both options seal to the roof (roof pay too); only Complete cleans out the attic.
  for (const o of ['essential', 'complete']) {
    assert.ok(keys(o).includes('exclusion:upper'));
    assert.ok(keys(o).includes('exclusion:roof'));
    assert.ok(['bat:tubes', 'bat:nests', 'bat:returnVisit'].every((k) => keys(o).includes(k)));
  }
  assert.equal(q.options.essential.byScope.exclusion, q.options.complete.byScope.exclusion);
  // 3 x $75 + $350 + $250 = $825, rounded to $830 (minimum $750).
  assert.equal(q.options.essential.byScope.bat, 830);
  // Complete adds 1,500 sq ft x ($1.75 + $0.50 + $2.35) = $6,900.
  assert.equal(q.options.complete.byScope.bat, 7730);
  assert.ok(keys('complete').includes('bat:batBlowIn'));
  assert.match(q.options.complete.lines.find((l) => l.key === 'batBlowIn').text, /R-49/);
  assert.equal(q.options.complete.warranty.years, 5);
  // The minimum, and bats without exclusion.
  assert.equal(P.quote({ exclusion: x, bat: { on: true, tubes: 1, nestingSites: 1, atticSqft: 100 } }, book, {}).options.essential.byScope.bat, 750);
  assert.match(P.quote({ bat: { on: true, tubes: 1, nestingSites: 1, atticSqft: 1000 } }, book, {}).errors.join(' '), /whole-home exclusion/);
  assert.match(P.quote({ exclusion: x, bat: { on: true, nestingSites: 1, atticSqft: 1000 } }, book, {}).errors.join(' '), /tubes/);
  // Quoted with attic insulation: the attic scope does the attic, no attic size needed here.
  const both = P.quote({ exclusion: x, bat: { on: true, tubes: 1, nestingSites: 2 }, attic: { on: true, sqft: 1200 } }, book, {});
  assert.ok(both.ok, both.errors.join(' '));
  assert.ok(!both.options.complete.lines.some((l) => l.key === 'guanoRemoval'));
  // Steve doesn't quote exclusion or bats.
  assert.deepEqual(P.quote({ exclusion: x, bat: { on: true, tubes: 1, nestingSites: 1, atticSqft: 1000 } }, book, { scopes: config.reps.find((r) => r.id === 'steve').scopes }).scopes, []);
});

test('record: a bat job, its work order, return visit and pup season', () => {
  const x = { on: true, length: 50, width: 30, stories: '2', condition: 'standard', roof: 'shingle', steepRoof: true };
  const inputs = { exclusion: x, bat: { on: true, tubes: 2, nestingSites: 1, atticSqft: 1400 } };
  // Bats marked on step 2: the bat quote is found, and its exclusion goes with it.
  const sub = submissionFor(inputs, { asked: {} });
  sub.checklist.push({ key: 'bats', status: 'problem', note: 'guano at the gable', photos: ['p9'] });
  const r = R.buildRecord({ submission: sub, config, customer, now: NOW });
  assert.deepEqual(r.reasons, { bat: 'found', exclusion: 'bat job' });
  assert.deepEqual(r.scopes, ['exclusion', 'bat']);
  const m = R.messages(r, { pdf: 'https://x/pdf' }, config);
  assert.match(m.text, /your bat removal and exclusion quote/);
  assert.doesNotMatch(m.text, /exclusion and bat/);
  assert.match(m.email.paragraphs.join(' '), /terms-and-conditions/);
  // Essential is whole home too: the roof hazard and the bat steps, no "no one-way doors".
  const plan = R.soldPlan(r, 'essential', 'completion', config, { today: '2026-12-16', soldBy: 'Joey J' });
  assert.match(plan.instructions, /foundation to the roof \(whole home: bat job\)/);
  assert.match(plan.instructions, /HAZARD: STEEP roof/);
  assert.match(plan.instructions, /BATS: 2 tube spot\(s\), 1 nesting site\(s\)\./);
  assert.match(plan.instructions, /Install the 2 one-way bat tube/);
  assert.doesNotMatch(plan.instructions, /No one-way doors/);
  assert.doesNotMatch(plan.instructions, /R-49/);
  // Crew days, then the return visit 2 weeks after the last one ($0, 2 hours).
  const last = plan.appointments[plan.days - 1].date;
  assert.equal(plan.appointments.length, plan.days + 1);
  const ret = plan.appointments[plan.days];
  assert.deepEqual([ret.visit, ret.price, ret.hours], ['bat return', 0, 2]);
  assert.ok(ret.date >= require('../../src/callReview/calendar').addDays(last, 14));
  assert.match(plan.task.description, /the return visit \(take the tubes down, seal those spots\) on /);
  const complete = R.soldPlan(r, 'complete', 'completion', config, { today: '2026-12-16', soldBy: 'Joey J' });
  assert.match(complete.instructions, /guano-soiled insulation \(1,400 sq ft\)/);
  // Sold in June: no tubes until August, then the return 2 weeks later.
  const june = R.soldPlan(r, 'essential', 'completion', config, { today: '2027-06-07', soldBy: 'Joey J' });
  assert.match(june.instructions, /PUP SEASON/);
  assert.doesNotMatch(june.instructions, /Install the 2 one-way/);
  assert.deepEqual(june.batVisits.map((v) => [v.visit, v.date]), [['bat tubes', '2027-08-02'], ['bat return', '2027-08-16']]);
  assert.ok(S.quoteSummary(r).length <= 255);
  assert.match(S.quoteSummary(r), /BATS: 2 bat tubes/);
  assert.ok(S.soldSummary(r, 'complete', 'completion', complete).length <= 255);
});

test('PDF: the scope of work page, per service and for every service, with the terms link', () => {
  const x = { on: true, length: 50, width: 30, stories: '1', condition: 'standard' };
  const r = R.buildRecord({ submission: submissionFor({ encapsulation: crawl, exclusion: x, bat: { on: true, tubes: 1, nestingSites: 1, atticSqft: 1000 } }), config, customer, now: NOW });
  const words = { summary: 'Summary sentence long enough to pass the check, about the crawl space.', findings: { moisture: 'Damp framing.', termites: 'Mud tubes.' } };
  const m = pdfModel(r, words, config, { photoFile: () => null, testMode: false, today: '2026-12-15' });
  assert.equal(m.headline, 'Your encapsulation and bat removal quote');
  assert.deepEqual(m.scopeServices.map((sv) => sv.name), ['Crawl space encapsulation', 'Exclusion', 'Bat removal']);
  assert.ok(m.scopeGeneral.some((g) => /not a general contractor/.test(g) && /foundations/.test(g) && /plumbing, electrical or HVAC/.test(g)));
  assert.ok(m.scopeGeneral.some((g) => /roof or ceilings/.test(g)));
  assert.ok(m.scopeGeneral.some((g) => /free of pests or mold/.test(g)));
  assert.ok(m.scopeGeneral.some((g) => /doesn't guarantee you'll never see a pest/.test(g)));
  assert.equal(m.termsUrl, 'https://catchypestsolutions.com/terms-and-conditions/');
  assert.ok(m.hasBat);
  const tpl = fs.readFileSync(path.join(__dirname, '..', 'templates', 'quote.html'), 'utf8');
  assert.match(tpl, /What our work covers, and what it doesn't/);
  assert.match(tpl, /Terms and Conditions at \{\{termsText\}\}/);
  // Every scope a rep can quote has its box, and the words stay customer-safe.
  for (const sc of ['encapsulation', 'exclusion', 'bat', 'attic']) assert.ok(config.scopeOfWork.services[sc], sc);
});

test('build: the page has the bat screen and the scope of work for the signing card', () => {
  const { page } = build({ url: 'https://script.google.com/macros/s/TEST/exec' });
  assert.ok(page.includes('SCREENS.bat'));
  assert.ok(page.includes('"termsUrl":"https://catchypestsolutions.com/terms-and-conditions/"'));
  assert.ok(!page.includes(String.fromCharCode(38)));
});

test('build: core checklist items carry their plan, so plans the customer has are hidden', () => {
  const { page } = build({ url: 'https://script.google.com/macros/s/TEST/exec' });
  for (const [key, plan] of [['insects', 'signature'], ['critters', 'critter'], ['termites', 'termite']]) {
    assert.ok(page.includes(`"key":"${key}","area":"core","scope":"core","plan":"${plan}"`), key);
  }
  assert.ok(page.includes("if (s === 'core') return coreKeys().length > 0;"));
  // Signature on the account: only Critter and TermiteShield are left to offer.
  const avail = P.corePlans({}, config.pricing, { plans: ['HomeShield - Signature Pest Control'] }).available;
  assert.deepEqual(avail, { signature: false, critter: true, termite: true });
  assert.deepEqual(P.corePlans({}, config.pricing, { plans: ['Catchy Club'] }).available, { signature: false, critter: false, termite: false });
});

test('who quotes what (Dec 18): encapsulation Steve H and Sidney M, exclusion and bats Joey J and Aaron W', () => {
  const scopes = Object.fromEntries(config.reps.map((r) => [r.id, r.scopes]));
  assert.deepEqual(scopes.steve, ['encapsulation', 'attic']);
  assert.deepEqual(scopes.sidney, ['encapsulation']);
  assert.deepEqual(scopes.joey, ['exclusion', 'bat', 'attic']);
  assert.deepEqual(scopes.aaron, ['exclusion', 'bat', 'attic']);
  // Joey's link can't send an encapsulation quote; Sidney's can't send exclusion.
  assert.throws(() => R.buildRecord({ submission: { ...submissionFor({ encapsulation: crawl }, { rep: 'steve' }), rep: 'joey' }, config, customer, now: NOW }), /encapsulation|quote/i);
  assert.match(P.quote({ exclusion: { on: true, length: 10, width: 10, condition: 'light' } }, book, { scopes: scopes.sidney }).errors.join(' '), /Pick at least one service/); // exclusion isn't one of Sidney's
});

test('guard rail (Dec 18): quote only what was found or what the customer asked for', () => {
  const ex = { exclusion: { on: true, length: 10, width: 10, condition: 'light' } };
  // Nothing marked for exclusion and no boxes: refused.
  assert.throws(() => R.buildRecord({ submission: submissionFor(ex, { asked: {} }), config, customer, now: NOW }), /nothing was marked for exclusion/);
  // One box isn't enough: both are needed.
  assert.throws(() => R.buildRecord({ submission: submissionFor(ex, { asked: { exclusion: { asked: true, confirmed: false } } }), config, customer, now: NOW }), /nothing was marked/);
  // A problem marked without a photo doesn't count.
  const noPhoto = submissionFor(ex, { asked: {} });
  noPhoto.checklist.push({ key: 'groundGaps', status: 'problem', photos: [] });
  assert.throws(() => R.buildRecord({ submission: noPhoto, config, customer, now: NOW }), /nothing was marked/);
  // Found: an entry point marked with a photo.
  const found = submissionFor(ex, { asked: {} });
  found.checklist.push({ key: 'groundGaps', status: 'problem', photos: ['p4'] });
  const rf = R.buildRecord({ submission: found, config, customer, now: NOW });
  assert.deepEqual(rf.reasons, { exclusion: 'found' });
  assert.match(R.messages(rf, { pdf: 'x' }, config).text, /your exclusion quote/);
  assert.equal(R.sheetRow(rf)['Customer asked'], '');
  // Asked: both boxes. The customer's text says they asked (they're the second check),
  // and the sheet and the sold task say so.
  const ra = R.buildRecord({ submission: submissionFor(ex, { asked: { exclusion: { asked: true, confirmed: true } } }), config, customer, now: NOW });
  assert.deepEqual(ra.reasons, { exclusion: 'asked' });
  assert.match(R.messages(ra, { pdf: 'x' }, config).text, /the exclusion quote you asked for/);
  assert.match(R.messages(ra, { pdf: 'x' }, config).email.paragraphs.join(' '), /The quote you asked for is attached/);
  assert.equal(R.sheetRow(ra)['Customer asked'], 'exclusion');
  assert.match(R.soldPlan(ra, 'essential', 'completion', config, { today: '2026-12-16', soldBy: 'Joey J' }).task.description, /The customer asked for exclusion \(nothing was found for it on the visit\)/);
  // Core plans: a matching step 2 item (insects -> Signature) or both boxes.
  const none = { ...customer, plans: [] };
  const withPlan = (asked, extra = []) => {
    const inputs = { ...ex, core: { signature: true, critter: false, termite: false, critterKind: 'small', homeSize: '' } };
    const q = P.quote(inputs, book, { creditAvailable: 0, scopes: config.reps.find((x) => x.id === 'daniel').scopes, plans: [] });
    const sub = submissionFor(inputs, { asked, credit: 0 });
    sub.checklist.push({ key: 'groundGaps', status: 'problem', photos: ['p4'] }, ...extra);
    sub.shown.plans = q.core.plans.map((x) => ({ key: x.key, initial: x.initial, every4Weeks: x.every4Weeks }));
    sub.shown.essential = q.options.essential.total;
    sub.shown.complete = q.options.complete.total;
    return R.buildRecord({ submission: sub, config, customer: none, now: NOW });
  };
  assert.throws(() => withPlan({}), /nothing was marked for HomeShield - Signature Pest Control/);
  assert.equal(withPlan({}, [{ key: 'insects', status: 'problem', photos: ['p5'] }]).reasons.signature, 'found');
  assert.equal(withPlan({ signature: { asked: true, confirmed: true } }).reasons.signature, 'asked');
  // The same check runs in the app (pricing.js is shared).
  const why = P.quoteReasons({ attic: { on: true } }, { atticDroppings: { status: 'problem', photos: ['a'] } }, {}, config.checklist, { scopes: ['attic'] });
  assert.deepEqual(why, { reasons: { attic: 'found' }, missing: [] });
  assert.deepEqual(P.quoteReasons({ attic: { on: true } }, {}, {}, config.checklist, { scopes: ['attic'] }).missing, ['attic']);
});
