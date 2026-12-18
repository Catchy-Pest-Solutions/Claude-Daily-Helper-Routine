const test = require('node:test');
const assert = require('node:assert');
const pricing = require('../lib/pricing');
const { parsePost } = require('../lib/slack');
const Q = require('../lib/quote');
const sheet = require('../lib/sheet');
const { loadConfig } = require('../lib/common');
const { taskDue, textSendAt } = require('../send');
const { payWindow, summarize } = require('../payroll');
const { nameMatch, findVisit, parseOfferLog, openOffers } = require('../collect');
const cal = require('../../src/callReview/calendar');

const config = loadConfig();
const cfgBase = config; // for tests that shadow config
const svc = (serviceCategoryId, statusId, extra = {}) => ({ serviceCategoryId, statusId, serviceCategoryName: serviceCategoryId, initialAmount: 0, ...extra });

// A test customer on Nov 6: a scratched one-time, a completed inspection ($149)
// and a completed one-time ($98).
const inspectionOnly = [
  svc('12504', 'CSC_SCRATCH', { initialAmount: 247, lastAppointmentDate: '2026-10-09' }),
  svc('12501', 'CSC_COMPLETE', { initialAmount: 149, lastAppointmentDate: '2026-10-21' }),
  svc('12504', 'CSC_COMPLETE', { initialAmount: 98, lastAppointmentDate: '2026-11-02' }),
];

test('inspection-only customer gets a credit for everything paid ($347 - $247 = $100, 2027 prices)', () => {
  const a = pricing.analyzeServices(inspectionOnly, config, { todayDate: '2026-11-06' });
  assert.equal(a.visitPaid, 247);
  const p = pricing.priceFor('critter', a, config, { variant: 'small' });
  assert.deepEqual([p.tier, p.regularInitial, p.initial, p.monthly, p.credit, p.commitment], ['visit_credit', 347, 100, 49, 247, '12-month']);
  assert.equal(pricing.priceFor('critter', a, config, { variant: 'wildlife' }).initial, 200);
  assert.equal(pricing.priceFor('critter', a, config).initial, 100); // small rodents if not given
  assert.equal(p.noAnnualInitial, undefined); // one plan only, no no-contract option
});

test('a completed plan with nothing active is a returning customer: 10% off the initial only', () => {
  const a = pricing.analyzeServices([svc('RODENT', 'CSC_COMPLETE', { initialAmount: 375 })], config);
  const p = pricing.priceFor('termite', a, config);
  assert.deepEqual([p.tier, p.variant, p.initial, p.monthly, p.credit], ['returning', 'M', 628, 29, 69]);
  assert.equal(pricing.priceFor('signature', a, config).initial, 268);
  assert.equal(pricing.priceFor('termite', a, config, { variant: 'S' }).initial, 538);
  assert.equal(pricing.priceFor('termite', a, config, { variant: 'L' }).initial, 718);
  assert.throws(() => pricing.priceFor('termite', a, config, { variant: 'XL' }), /homeSize must be one of S, M, L/);
});

test('another active plan (any property) gets 40% off the no-contract price (2027 sheet)', () => {
  const a = pricing.analyzeServices([svc('GPCONETIME', 'CSC_ACTIVE'), ...inspectionOnly], config);
  const c = pricing.priceFor('critter', a, config, { variant: 'small' });
  assert.deepEqual([c.tier, c.regularInitial, c.initial, c.monthly, c.credit, c.commitment], ['other_plan', 397, 238, 34, 159, 'none']);
  assert.equal(pricing.priceFor('critter', a, config, { variant: 'wildlife' }).initial, 298);
  assert.equal(pricing.priceFor('signature', a, config).initial, 208); // covered, but the price math still holds
  assert.equal(pricing.priceFor('signature', a, config).monthly, 44);
  // TermiteShield by home size: $647 / $747 / $847 less 40%.
  assert.deepEqual(['S', 'M', 'L'].map((v) => pricing.priceFor('termite', a, config, { variant: v }).initial), [388, 448, 508]);
  assert.equal(pricing.priceFor('termite', a, config).monthly, 19);
  assert.equal(a.covered.signature, 'GPCONETIME');
  // What collect.js hands the routine: every plan and variant.
  const all = pricing.allPrices(a, config);
  assert.deepEqual(Object.keys(all).sort(), ['critter_small', 'critter_wildlife', 'signature', 'termite', 'termite_L', 'termite_M', 'termite_S']);
});

test('Catchy Club covers everything; pending/complete plans cover nothing', () => {
  const club = pricing.analyzeServices([svc('11001', 'CSC_ACTIVE')], config);
  assert.ok(club.catchyClub);
  assert.ok(club.covered.termite && club.covered.critter && club.covered.signature);
  const done = pricing.analyzeServices([svc('TERMSRV', 'CSC_COMPLETE')], config);
  assert.deepEqual(done.covered, {});
});

test('exclusion: never on a Critter Control quote since Dec 8 (remediation visit instead); the old rule behind the switch', () => {
  assert.equal(pricing.exclusionFor(['rodent_droppings'], {}, config), false);
  assert.equal(pricing.exclusionFor(['yard_burrows'], {}, config), false);
  assert.equal(pricing.exclusionFor(['termites'], {}, config), null);
  // quoteExclusion back on: rodent signs inside mean exclusion unless the tech says no.
  const old = { ...config, plans: { ...config.plans, critter: { ...config.plans.critter, quoteExclusion: true } }, findings: config.findings.map((f) => (f.key === 'rodent_droppings' ? { ...f, exclusionDefault: true } : f)) };
  assert.equal(pricing.exclusionFor(['rodent_droppings'], {}, old), true);
  assert.equal(pricing.exclusionFor(['rodent_droppings'], { techSaysNoExclusion: true }, old), false);
  assert.equal(pricing.exclusionFor(['yard_burrows'], {}, old), false);
});

test('bonus: every finding is paid, even on one quote; same on every visit (no 1.5x since Dec 8)', () => {
  // Version 2.0 bonuses (Daniel, Dec 7; carpenter bees $3 since Dec 9).
  assert.deepEqual(pricing.bonusFor(['carpenter_bees', 'stinging_nest'], {}, config).perPlan, { signature: 5 });
  assert.deepEqual(pricing.bonusFor(['rodent_droppings', 'yard_burrows'], {}, config).perPlan, { critter: 8 });
  assert.equal(pricing.bonusFor(['rodent_droppings'], { visitCategory: '12504' }, config).total, 4);
  assert.equal(pricing.bonusFor(['termites'], { visitCategory: '12501' }, config).total, 10);
  assert.equal(pricing.bonusFor(['termites', 'rodent_droppings'], { visitCategory: 'GPCONETIME' }, config).total, 14);
  assert.deepEqual(pricing.bonusFor(['moisture_over_20', 'fungi_mold'], {}, config).perPlan, { encapsulation: 7 });
});

test('parsePost reads both post formats', () => {
  assert.deepEqual(
    (({ customerId, name }) => ({ customerId, name }))(parsePost('Pat Sample *Customer ID: 15910*\ntermite damage')),
    { customerId: '15910', name: 'Pat Sample' },
  );
  assert.equal(parsePost('Customer: Jane Doe #12345 wasp nest by the deck').customerId, '12345');
  assert.equal(parsePost('Customer: Jane Doe #12345 wasp nest').name, 'Jane Doe');
  assert.ok(parsePost('Quote request: Jane Doe #12345 wants mosquito').quoteRequest);
  assert.equal(parsePost('no id here').customerId, null);
});

test('nameMatch tolerates a typo in the last name', () => {
  assert.equal(nameMatch('Pat Samplle', { firstName: 'Pat', lastName: 'Sample' }), 'close');
  assert.equal(nameMatch('Pat Sample', { firstName: 'Pat', lastName: 'Sample' }), 'exact');
  assert.equal(nameMatch('Joe Smith', { firstName: 'Pat', lastName: 'Sample' }), 'none');
});

test('findVisit accepts the post day or one day after, by that tech only', () => {
  const tech = { employeeId: '17829' };
  const appts = [{ appointmentId: '1', appointmentDate: '2026-11-05', statusId: 'SVC_TICK_COMPLETED', primaryTechnicianId: '17829' }];
  assert.equal(findVisit(appts, { tech, postDate: '2026-11-06', config: { ...config, testAllowAnyVisit: false }, test: false }).appointmentId, '1');
  assert.equal(findVisit(appts, { tech, postDate: '2026-11-07', config: { ...config, testAllowAnyVisit: false }, test: false }), null);
  assert.equal(findVisit(appts, { tech: { employeeId: '15783' }, postDate: '2026-11-05', config: { ...config, testAllowAnyVisit: false }, test: false }), null);
  assert.equal(findVisit(appts, { tech, postDate: '2026-11-09', config, test: true }).waived, true);
});

const post = {
  ts: '1.1', postDate: '2026-11-06', postedAt: '2026-11-06T10:15:00.000-05:00', postTime: '10:15 AM', link: 'x',
  tech: { name: 'Dustin', fullName: 'Dustin M.' },
  customer: { id: '99999', firstName: 'Pat', lastName: 'Sample', street: '1 Test Lane', serviceAddress: '1 Test Lane, Asheville, NC', phones: [] },
  visit: { date: '2026-11-06', category: '12504' }, photos: [{ path: 'a.jpg' }],
  plans: pricing.analyzeServices(inspectionOnly, config, { todayDate: '2026-11-06' }),
  checks: { covered: {}, priorOfferPlans: [] },
};
const decision = {
  ts: '1.1', action: 'quote', findings: ['rodent_droppings'], plan: 'critter', critterKind: 'small', headline: 'Rodent droppings',
  found: ['x'], email: { intro: ['Hi Pat,'] },
  text: { body: 'Hi Pat, this is Catchy Pest Solutions. During your service Friday, your technician, Dustin, found droppings. We can take care of it for $100 (details in the picture). Would you like us to schedule this? Reply YES and our office will get you on the schedule, or NO if not right now.' },
};

test('a good decision passes; the text must quote the computed price and the right day', () => {
  assert.deepEqual(Q.checkDecision(decision, post, config), []);
  const m = Q.quoteModel(decision, post, config, { today: '2026-11-06' });
  assert.equal(m.initial, '$100');
  assert.equal(m.creditExpiresYmd, '2027-02-04');
  assert.equal(Q.checkTextPrice(decision.text.body, m), null);
  assert.match(Q.checkTextPrice(decision.text.body.replace('$100', '$400'), m), /initial fee \$100/);
  // Critter Control needs small rodents or wildlife; TermiteShield sizes are S, M, L.
  const { critterKind, ...noKind } = decision;
  assert.match(Q.checkDecision(noKind, post, config).join(), /needs "critterKind"/);
  assert.match(Q.checkDecision({ ...decision, critterKind: 'bats' }, post, config).join(), /needs "critterKind"/);
  assert.match(Q.checkDecision({ ...decision, homeSize: 'L' }, post, config).join(), /homeSize only goes on a Carolina TermiteShield quote/);
  assert.match(Q.checkDecision({ ...decision, largeHome: true }, post, config).join(), /largeHome is gone/);
  assert.equal(Q.checkDayNames([decision.text.body], m), null);
  assert.match(Q.checkDayNames([decision.text.body.replace('Friday', 'Thursday')], m), /visit was Friday/);
});

test('decisions that must not go out are refused', () => {
  const covered = { ...post, checks: { covered: { critter: 'HomeShield - Critter Control' }, priorOfferPlans: [] } };
  assert.match(Q.checkDecision(decision, covered, config).join(), /already covered/);
  const repeat = { ...post, checks: { covered: {}, priorOfferPlans: ['critter'] } };
  assert.match(Q.checkDecision(decision, repeat, config).join(), /already quoted/);
  assert.match(Q.checkDecision({ ...decision, text: { body: 'Our AI found it for $200. Reply YES' } }, post, config).join(), /AI/);
  assert.match(Q.checkDecision({ ...decision, text: { body: '$200 on a 12-month plan. Reply YES' } }, post, config).join(), /12-month/);
  assert.match(Q.checkDecision({ ...decision, findings: ['termites', 'rodent_droppings'] }, post, config).join(), /one plan/);
});

test('one text and one email per customer: the first quote carries the text for all of them', () => {
  const termite = { ts: '1.2', action: 'quote', findings: ['wood_to_ground'], plan: 'termite', headline: 'Siding to ground', found: ['x'], email: { body: ['Siding touches the ground.'] } };
  const other = { ...post, ts: '1.2' };
  const posts = [post, other, { ...post, ts: '2.1', customer: { ...post.customer, id: '11111' } }];
  const decisions = [decision, termite, { ...decision, ts: '2.1' }];
  const groups = Q.customerGroups(decisions, posts);
  assert.equal(groups.get('1.1:critter').primary, true);
  assert.equal(groups.get('1.2:termite').primary, false);
  assert.equal(groups.get('1.2:termite').group.length, 2);
  assert.equal(groups.get('2.1:critter').group.length, 1);
  // The second quote has no text of its own; it needs its email section.
  assert.deepEqual(Q.checkDecision(termite, other, config, posts, { secondary: true }), []);
  assert.match(Q.checkDecision({ ...termite, text: { body: 'x' } }, other, config, posts, { secondary: true }).join(), /leave text\.body off/);
  // The one text quotes both prices, each in its covers words, and the email.
  const models = [Q.quoteModel(decision, post, config, { today: '2026-11-06' }), Q.quoteModel(termite, other, config, { today: '2026-11-06' })];
  const good = `We can take care of the mice for ${models[0].initial}, which covers ${models[0].coversText}, and protect your home for ${models[1].initial}, which covers ${models[1].coversText} (details in the pictures). We also emailed you the photos and details. Reply YES`;
  assert.deepEqual(Q.checkGroupText(good, models, { hasEmail: true }), []);
  assert.match(Q.checkGroupText(good.replace(models[1].initial, '$1'), models, { hasEmail: true }).join(), /TermiteShield initial fee/);
  assert.match(Q.checkGroupText(good.replace(' We also emailed you the photos and details.', ''), models, { hasEmail: true }).join(), /emailed them/);
  assert.match(Q.checkGroupText(good, models, { hasEmail: false }).join(), /no email address/);
});

test("techs who don't sign: no name in the customer's messages, cards say 'What we found'", () => {
  const unsigned = { ...post, tech: { ...post.tech, signMessages: false } };
  assert.match(Q.checkDecision(decision, unsigned, config).join(), /Dustin doesn't sign/);
  const plain = { ...decision, text: { body: decision.text.body.replace('your technician, Dustin,', 'our technician') } };
  assert.deepEqual(Q.checkDecision(plain, unsigned, config), []);
  const m = Q.quoteModel(plain, unsigned, config, { today: '2026-11-06' });
  assert.equal(m.foundBy, 'What we found');
  assert.equal(m.signed, false);
  assert.equal(Q.quoteModel(decision, post, config, { today: '2026-11-06' }).foundBy, 'What Dustin found');
});

test('texts go at 10 AM; tasks are due 1 PM, Saturday runs move to Monday', () => {
  const sat8 = cal.easternToMs('2026-11-07', '08:00');
  assert.equal(taskDue(sat8, config), cal.easternIso(cal.easternToMs('2026-11-09', '13:00')));
  assert.equal(taskDue(sat8, { ...config, officeWorksSaturday: true }), cal.easternIso(cal.easternToMs('2026-11-07', '13:00')));
  assert.equal(textSendAt(cal.easternToMs('2026-11-06', '08:00'), config), cal.easternToMs('2026-11-06', '10:00'));
  assert.equal(textSendAt(cal.easternToMs('2026-11-06', '11:00'), config), null);
});

test('pay week: Thursday covers last Thursday through Wednesday', () => {
  assert.deepEqual(payWindow('2026-11-12'), { start: '2026-11-05', end: '2026-11-11' });
  const rows = [
    { 'Visit date': '2026-11-05', Tech: 'Dustin M.', Counted: 'yes', Bonus: '$4.50', Customer: 'A', Plan: 'critter' },
    { 'Visit date': '11/12/2026', Tech: 'Dustin M.', Counted: 'yes', Bonus: '3', Customer: 'B', Plan: 'critter' },
    { 'Visit date': '2026-11-06', Tech: 'Dustin M.', Counted: 'no', Bonus: '0' },
  ];
  const d = summarize(rows, Object.values(config.technicians), payWindow('2026-11-12'), { 17907: 4 }).find((t) => t.tech === 'Dustin M.');
  assert.deepEqual([d.total, d.counted, d.notCounted], [4.5, 1, 1]);
  const max = summarize(rows, Object.values(config.technicians), payWindow('2026-11-12'), { 17907: 4 }).find((t) => t.tech === 'Max R.');
  assert.ok(max.lowParticipation);
});

test('sheet CSV round-trips commas, quotes and newlines', () => {
  const rows = [['Post ID', 'Reason'], ['1.1', 'said "no", then\nyes']];
  assert.deepEqual(sheet.parseCsv(sheet.toCsv(rows)), rows);
});

test('sheet layout: pay weeks newest first, each tech followed by a SUMIFS total, then the week', () => {
  assert.equal(sheet.payWeekOf('2026-11-06'), 'Nov 5 - Nov 11, 2026');
  assert.equal(sheet.payWeekOf('11/12/2026'), 'Nov 12 - Nov 18, 2026');
  const out = sheet.layout([
    { 'Visit date': '2026-11-06', Tech: 'Dustin M.', Bonus: 4.5, Quote: 200, 'Post ID': '1:critter' },
    { 'Visit date': '2026-11-13', Tech: 'Aaron W', Bonus: 4, 'Post ID': '2:termite' },
    { 'Visit date': '2026-11-07', Tech: 'Aaron W', Bonus: 2, 'Post ID': '3:signature' },
  ]);
  const col = (name) => sheet.COLUMNS.indexOf(name);
  assert.equal(out[1][col('Pay week')], 'Nov 12 - Nov 18, 2026');
  assert.equal(out[2][col('Tech')], 'Aaron W - week total');
  assert.equal(out[2][col('Bonus')], '=DOLLAR(SUMIFS(F:F,A:A,A2,B:B,"Aaron W"))');
  assert.equal(out[3][col('Tech')], 'ALL TECHS - week total');
  assert.equal(out[5][col('Tech')], 'Aaron W'); // older week, sorted by tech
  assert.equal(out[6][col('Tech')], 'Aaron W - week total'); // right under Aaron's leads
  assert.equal(out[7][col('Bonus')], '$4.50');
  assert.equal(out[7][col('Quote')], '$200');
  assert.equal(out[8][col('Tech')], 'Dustin M. - week total');
  assert.equal(out[9][col('Tech')], 'ALL TECHS - week total');
  // Reading it back skips the total rows.
  const back = sheet.rowsToObjects(sheet.parseCsv(sheet.toCsv(out))).items;
  assert.deepEqual(back.map((r) => r['Post ID']), ['2:termite', '3:signature', '1:critter']);
});

test('office task: customer ID first, customer notes and custom-quote alert when given', () => {
  const { taskDescription } = require('../send');
  const m = Q.quoteModel(decision, post, config, { today: '2026-11-06' });
  const text = taskDescription({ decision: { ...decision, customerNotes: 'Wants it before Thanksgiving. Call his wife Ann.', officeAlert: 'Possible bats.' }, post, model: m, results: { email: 'sent', text: 'scheduled', textAtMs: Date.parse('2026-11-06T15:00:00Z') }, action: 'quote', sentAtMs: Date.parse('2026-11-06T13:05:00Z') });
  assert.match(text, /^Customer ID: 99999\n/);
  assert.match(text, /Customer notes:\nWants it before Thanksgiving\.\nCall his wife Ann\./);
  assert.match(text, /Custom quote needed:\nPossible bats\./);
  assert.doesNotMatch(text, /slack|appointment|drive\.google/i);
  assert.doesNotMatch(taskDescription({ decision, post, model: m, results: { email: 'sent', text: 'sent' }, action: 'quote', sentAtMs: Date.now() }), /Customer notes/);
});

test('quote request for one of our plans is priced like a finding, without photos, $4 for TermiteShield', () => {
  const req = {
    ts: '1.1', action: 'quote', findings: ['quote_request'], plan: 'termite', headline: 'Termite protection',
    found: ['Asked about termite protection.'], email: { intro: ['Hi Pat,'] },
    text: { body: 'Hi Pat, this is Catchy Pest Solutions. During your service Friday you asked your technician, Dustin, about termite protection, so we put together a quote. We can protect your home for $450 (details in the picture). Would you like us to schedule this? Reply YES and our office will get you on the schedule, or NO if not right now.' },
  };
  const noPhotos = { ...post, photos: [] };
  assert.deepEqual(Q.checkDecision(req, noPhotos, config), []);
  const m = Q.quoteModel(req, noPhotos, config, { today: '2026-11-06' });
  assert.deepEqual([m.request, m.plan, m.initial, m.bonus], [true, 'termite', '$450', 4]);
  assert.equal(Q.checkTextPrice(req.text.body, m), null);
  // Critter requests never include exclusion since Dec 8 (a remediation visit quotes it).
  assert.equal(Q.quoteModel({ ...req, plan: 'critter' }, noPhotos, config, { today: '2026-11-06' }).exclusion, false);
  assert.equal(Q.quoteModel({ ...req, plan: 'critter', techSaysNoExclusion: true }, noPhotos, config, { today: '2026-11-06' }).exclusion, false);
  // Needs one of our plans; a finding still needs photos.
  assert.match(Q.checkDecision({ ...req, plan: 'mosquito' }, noPhotos, config).join(), /quote request needs plan/);
  assert.match(Q.checkDecision(decision, noPhotos, config).join(), /no photos/);
});

test('price covers: the tech\'s finding goes to the top, exclusion only on the with-exclusion price, monthly line last', () => {
  const sig = Q.priceCovers('signature', ['stinging_nest'], null, '$44', config);
  assert.match(sig.lines[0], /^Active nests treated and removed/);
  assert.ok(!sig.lines.some((l) => /carpenter/i.test(l)));
  assert.deepEqual(sig.items[0], { text: sig.lines[0], top: true });
  assert.equal(sig.monthlyLine, 'Then $44 a month, starting month 4');
  assert.match(sig.text, /removing the nests/);

  const gap = Q.priceCovers('critter', ['exclusion_needed'], true, '$49', config);
  assert.match(gap.lines[0], /^Entry points sealed/);
  assert.match(gap.text, /^sealing the entry points/);
  assert.match(gap.details[0], /don't do construction repairs/);

  const burrows = Q.priceCovers('critter', ['yard_burrows'], false, '$49', config);
  assert.ok(!burrows.lines.some((l) => /Entry points/.test(l)));
  assert.ok(burrows.lines.some((l) => /Two-week follow-up/.test(l)));
  assert.ok(!/entry points/.test(burrows.text));
  assert.match(burrows.text, /granular repellent/);

  const droppings = Q.priceCovers('critter', ['rodent_droppings'], true, '$49', config);
  assert.ok(droppings.lines.some((l) => /Entry points/.test(l)));
  assert.match(droppings.text, /sealing the entry points/);

  const termite = Q.priceCovers('termite', ['wood_to_ground'], null, '$29', config);
  assert.equal(termite.lines[0], 'Wood-to-ground areas treated directly');
  assert.equal(termite.text, 'the soil treatment and bait stations, with a damage warranty');
  assert.match(termite.finePrint.join(' '), /not damage that's already there/);
  const request = Q.priceCovers('termite', ['quote_request'], null, '$29', config);
  assert.ok(request.items.every((i) => !i.top));
});

test('the text must say what the price covers in the fixed words', () => {
  const m = Q.quoteModel(decision, post, config, { today: '2026-11-06' });
  assert.equal(m.monthlyLine, `Then ${m.monthly} a month, starting month 4`);
  assert.match(Q.checkTextCovers(decision.text.body, m), /which covers 7 days of daily visits/);
  const good = decision.text.body.replace('$100 (details', `$100, which covers ${m.coversText} (details`);
  assert.equal(Q.checkTextCovers(good, m), null);
  assert.equal(Q.checkTextCovers(good.replace('7 days', '7  Days'), m), null);
});

test('one quote per plan: text pieces join, and other posts merge in with their own findings', () => {
  assert.equal(Q.priceCovers('signature', ['carpenter_bees', 'stinging_nest'], null, '$44', config).text, 'foaming the carpenter bee holes, removing the nests and your first 3 treatments');
  assert.equal(Q.priceCovers('critter', ['rodent_droppings', 'yard_burrows'], true, '$49', config).text, 'sealing the entry points, 7 days of daily visits and a granular repellent');
  assert.equal(Q.priceCovers('critter', ['rodent_droppings', 'yard_burrows'], false, '$49', config).text, '7 days of daily visits and a granular repellent');

  // Droppings in one post, mole burrows in another: one Critter quote (no exclusion since Dec 8).
  const gapPost = { ...post, ts: '1.1' };
  const burrowPost = { ...post, ts: '2.2' };
  const merged = { ...decision, findings: ['rodent_droppings'], techSaysNoExclusion: false, alsoPosts: [{ ts: '2.2', findings: ['yard_burrows'] }] };
  assert.deepEqual(Q.checkDecision(merged, gapPost, config, [gapPost, burrowPost]), []);
  assert.deepEqual(Q.allFindings(merged), ['rodent_droppings', 'yard_burrows']);
  const m = Q.quoteModel(merged, gapPost, config, { today: '2026-11-06' });
  assert.equal(m.exclusion, false);
  assert.equal(m.bonus, 4); // this post's own finding ($4, same on a one-time visit); the burrow post is paid on its own row
  // Exclusion needed was retired Dec 8: it no longer counts.
  assert.match(Q.checkDecision({ ...decision, findings: ['exclusion_needed'] }, gapPost, config, [gapPost]).join(), /retired/);
  assert.deepEqual(Q.checkDecision({ ts: '1.1', action: 'skip', findings: ['exclusion_needed'], techMessage: 'Didn\'t count.' }, gapPost, config, [gapPost]), []);

  const stranger = { ...burrowPost, customer: { ...post.customer, id: '11111' } };
  assert.match(Q.checkDecision(merged, gapPost, config, [gapPost, stranger]).join(), /different customer/);
  assert.match(Q.checkDecision(merged, gapPost, config, [gapPost]).join(), /no collected post/);
  assert.match(Q.checkMerges(merged, [merged, { ts: '2.2', action: 'quote', findings: ['yard_burrows'] }], config).join(), /can't have its own critter decision/);
  assert.deepEqual(Q.checkMerges(merged, [merged, { ts: '2.2', action: 'quote', findings: ['termites'] }], config), []);
});

test('a merged post gets its own sheet row: its findings, its bonus, no second quote', () => {
  const { mergedRows } = require('../send');
  const other = { ...post, ts: '2.2', tech: { name: 'Aaron', fullName: 'Aaron W' }, visit: { date: '2026-11-06', category: 'RODENT' } };
  const merged = { ...decision, findings: ['rodent_droppings'], techSaysNoExclusion: false, alsoPosts: [{ ts: '2.2', findings: ['yard_burrows'] }] };
  const m = Q.quoteModel(merged, post, config, { today: '2026-11-06' });
  const [row] = mergedRows({ decision: merged, model: m, posts: [post, other], config });
  assert.equal(row['Post ID'], '2.2:critter');
  assert.equal(row.Tech, 'Aaron W');
  assert.equal(row.Bonus, 4);
  assert.equal(row.Quote, '');
  assert.equal(row.Status, 'quoted');
  assert.match(row.Finding, /burrows/);
  assert.match(row.Notes, /same quote as post 1\.1/);
  // Dec 4: a sent quote pays even with missing steps; the sheet notes the tip.
  const [tip] = mergedRows({ decision: { ...merged, alsoPosts: [{ ts: '2.2', findings: ['yard_burrows'], missingSteps: ['wide photo'] }] }, model: m, posts: [post, other], config });
  assert.deepEqual([tip.Bonus, tip.Counted], [4, 'yes']);
  assert.match(tip.Notes, /bonus paid; tip for next time: wide photo/);
  // Dec 8: an office task pays too (one photo still gets the bonus, plus a reminder).
  const [office] = mergedRows({ decision: { ...merged, action: 'commercial', alsoPosts: [{ ts: '2.2', findings: ['yard_burrows'], missingSteps: ['wide photo'] }] }, model: m, posts: [post, other], config });
  assert.deepEqual([office.Bonus, office.Counted], [4, 'yes']);
});

test('sheet Post IDs always keep a ":" so Google Sheets doesn\'t round the Slack ts', () => {
  const { sheetPostId } = require('../send');
  assert.equal(sheetPostId({ ts: '1794243334.617239', action: 'skip' }), '1794243334.617239:none');
  assert.equal(sheetPostId({ ts: '1794251167.644139', action: 'quote', plan: 'termite' }), '1794251167.644139:termite');
});

test('bats on a Critter Control customer: custom_quote, a task for the office, no coverage stop', () => {
  const covered = { ...post, checks: { covered: { critter: 'HomeShield - Critter Control' }, priorOfferPlans: [] } };
  const bats = { ts: '1.1', action: 'custom_quote', findings: ['rodent_droppings'], plan: 'critter', officeAlert: 'Possible bats.' };
  assert.deepEqual(Q.checkDecision(bats, covered, config), []);
  assert.match(Q.checkDecision({ ...bats, action: 'quote' }, covered, config).join(), /already covered/);
});

test('tech notes: thank you with the bonus and the pay-week total, read from the sheet', () => {
  const { notesFor } = require('../tech-notes');
  const week = 'Nov 5 - Nov 11, 2026';
  const rows = [
    { 'Pay week': week, Tech: 'Aaron W', Customer: 'Karen Gerry', Quote: '$399', Plan: 'Carolina TermiteShield', Bonus: '$2', Counted: 'yes', 'Post ID': '1.1:termite' },
    { 'Pay week': week, Tech: 'Aaron W', Customer: 'Jim Kerley', Quote: '$324', Bonus: '$0', Counted: 'no', 'Post ID': '2.2:critter' },
    { 'Pay week': week, Tech: 'Aaron W', Customer: 'Susan Justus', Quote: '$399', Bonus: '$2', Counted: 'yes', 'Post ID': '3.3:termite' },
  ];
  const posts = ['1.1', '2.2', '3.3', '4.4'].map((ts) => ({ ts, tech: { name: 'Aaron', fullName: 'Aaron W' } }));
  const notes = notesFor({
    rows,
    posts,
    decisions: [
      { ts: '1.1', action: 'quote', plan: 'termite' },
      { ts: '2.2', action: 'quote', plan: 'critter', techMessage: 'Next time add a second photo.' },
      { ts: '3.3', action: 'quote', plan: 'termite', missingSteps: ['a second photo'], techMessage: 'Tip: next time add a second photo.' },
      { ts: '4.4', action: 'skip', techMessage: "Didn't count: they already have Critter Control." },
    ],
  });
  assert.equal(notes[0].text, 'Quote sent to Karen Gerry (TermiteShield, $399). $2 bonus added, thank you Aaron! Your bonuses this pay week (Nov 5 - Nov 11): $4.');
  assert.equal(notes[1].text, 'Quote sent to Jim Kerley (Critter Control, $324). Next time add a second photo. Your bonuses this pay week (Nov 5 - Nov 11): $4.');
  assert.equal(notes[2].text, 'Quote sent to Susan Justus (TermiteShield, $399). $2 bonus added, thank you Aaron! Tip: next time add a second photo. Your bonuses this pay week (Nov 5 - Nov 11): $4.');
  assert.equal(notes[3].text, "Didn't count: they already have Critter Control.");
});

test('one Briostack task per customer: both quotes under one header and one Next', () => {
  const { groupTask } = require('../send');
  const termite = { ts: '1.2', action: 'quote', findings: ['wood_to_ground'], plan: 'termite', headline: 'Siding to ground', found: ['Siding touches the soil.'], email: { body: ['x'] } };
  const results = { email: 'sent', text: 'sent', textAtMs: Date.parse('2026-11-06T15:00:00Z') };
  const items = [
    { decision, post, model: Q.quoteModel(decision, post, config, { today: '2026-11-06' }), results, action: 'quote', sentAtMs: results.textAtMs },
    { decision: termite, post, model: Q.quoteModel(termite, post, config, { today: '2026-11-06' }), results, action: 'quote', sentAtMs: results.textAtMs },
  ];
  const one = groupTask(items.slice(0, 1), { test: false });
  assert.equal(one.title, 'Inspection finding: HomeShield Critter Control quote — Pat Sample');
  const both = groupTask(items, { test: false });
  assert.equal(both.title, 'Inspection findings: HomeShield Critter Control quote + Carolina TermiteShield quote — Pat Sample');
  assert.equal(both.description.match(/Customer ID: 99999/g).length, 1);
  assert.equal(both.description.match(/^Next:/gm).length, 1);
  assert.match(both.description, /1\. HomeShield Critter Control quote\nFound by Dustin/);
  assert.match(both.description, /2\. Carolina TermiteShield quote\nFound by Dustin/);
});

test('task titles fit Briostack\'s 100-character limit and keep the customer name', () => {
  const { fitTaskTitle } = require('../send');
  // Nov 12: this one was 101 characters and Briostack refused the task.
  const costello = fitTaskTitle('Inspection findings: Carolina TermiteShield quote + HomeShield Critter Control quote', 'Andrew Costello');
  assert.equal(costello, 'Inspection findings: TermiteShield quote + Critter Control quote — Andrew Costello');
  assert.equal(fitTaskTitle('Inspection finding: HomeShield Critter Control quote', 'Pat Sample'), 'Inspection finding: HomeShield Critter Control quote — Pat Sample');
  const long = fitTaskTitle('Inspection findings: Carolina TermiteShield quote + HomeShield Critter Control quote + HomeShield Signature quote + business to price', 'Jimmy & Angel Brown');
  assert.ok(long.length <= 100, long);
  assert.match(long, /… — Jimmy & Angel Brown$/);
});

test('quote requests pay by what the customer asked for (Dec 9), no 1.5x', () => {
  const pay = (kind) => pricing.bonusFor(['quote_request'], { visitCategory: '12501', requestKind: kind }, config).total;
  assert.deepEqual(['critter', 'termite', 'remediation', 'bat'].map(pay), [4, 4, 4, 4]);
  assert.deepEqual(['signature', 'one_time', 'wdir'].map(pay), [2, 2, 2]);
  assert.deepEqual(['other', 'mosquito', undefined].map(pay), [3, 3, 3]);
  // On a quote: the plan they asked about sets the pay.
  const request = { ...decision, findings: ['quote_request'], plan: 'critter', techSaysNoExclusion: false };
  const m = Q.quoteModel(request, { ...post, photos: [] }, config, { today: '2026-11-06' });
  assert.equal(m.request, true);
  assert.equal(m.bonus, 4);
  assert.equal(m.exclusion, false);
  assert.equal(Q.quoteModel({ ...request, plan: 'signature' }, { ...post, photos: [] }, config, { today: '2026-11-06' }).bonus, 2);
  // An office-task quote request must say what they asked for.
  const task = { ts: '1.1', action: 'quote_request', findings: ['quote_request'], reason: 'wants a mosquito quote' };
  assert.match(Q.checkDecision(task, post, config).join(), /requestKind/);
  assert.deepEqual(Q.checkDecision({ ...task, requestKind: 'other' }, post, config), []);
  // A photo of the home on a quote request is fine (it goes on the card).
  assert.deepEqual(Q.checkDecision({ ...request, text: undefined }, post, config).filter((e) => /photo/.test(e)), []);
});

test('bats: an upsell that books a Bat Remediation visit, never a priced quote (Dec 17)', () => {
  const critterPost = { ...post, checks: { ...post.checks, covered: { critter: 'HomeShield - Critter Control' } } };
  const d = { ts: post.ts, action: 'upsell', findings: ['bats'], plan: 'bat' };
  assert.deepEqual(Q.checkDecision(d, post, config), []);
  // Critter Control doesn't cover bats: still booked.
  assert.deepEqual(Q.checkDecision(d, critterPost, config), []);
  assert.match(Q.checkDecision({ ...d, action: 'quote' }, post, config).join(), /bat findings book an in-person visit: use action "upsell"/);
  assert.match(Q.checkDecision(d, { ...post, checks: { ...post.checks, priorOfferPlans: ['bat'] } }, config).join(), /already sent to the office/);
  assert.deepEqual(pricing.bonusFor(['bats'], {}, config).perPlan, { bat: 4 });
  assert.ok(!require('node:fs').existsSync(require('node:path').join(__dirname, '..', 'lib', 'bat.js')));
  assert.equal(config.batRemediation, undefined);
});

test('TermiteShield by home size: S, M (the default) or L; over 5,000 sq ft is a custom quote (2027 prices)', () => {
  const active = { ...post, plans: pricing.analyzeServices([svc('GPCONETIME', 'CSC_ACTIVE')], config, { todayDate: '2026-12-18' }) };
  const termite = { ts: '1.1', action: 'quote', findings: ['wood_to_ground'], plan: 'termite', headline: 'x', found: ['x'] };
  const m = Q.quoteModel(termite, active, config, { today: '2026-12-18' });
  assert.deepEqual([m.variant, m.wasPrice, m.initial, m.monthly], ['M', '$747', '$448', '$19']);
  const big = Q.quoteModel({ ...termite, homeSize: 'L' }, active, config, { today: '2026-12-18' });
  assert.deepEqual([big.wasPrice, big.initial, big.variantLabel], ['$847', '$508', 'home 3,000-5,000 sq ft']);
  assert.equal(Q.quoteModel({ ...termite, homeSize: 'S' }, active, config, { today: '2026-12-18' }).initial, '$388');
  assert.match(Q.checkDecision({ ...termite, homeSize: 'XL' }, active, config).join(), /needs "homeSize".*over 5,000 sq ft: action "custom_quote"/);
  assert.doesNotMatch(Q.checkDecision({ ...termite, homeSize: 'S' }, active, config).join(), /homeSize/);
  assert.doesNotMatch(Q.checkDecision(termite, active, config).join(), /homeSize/); // M when left out
  assert.throws(() => pricing.priceFor('signature', active.plans, config, { variant: 'L' }), /has no variants/);
});

test('messages come from Catchy Pest Solutions and ask for YES or NO (Daniel, Nov 24)', () => {
  const asTech = { ...decision, text: { body: decision.text.body.replace('this is Catchy Pest Solutions. During your service Friday, your technician, Dustin, found', "it's Dustin. I did your service Friday and found") } };
  assert.match(Q.checkDecision(asTech, post, config).join(), /comes from the company/);
  assert.match(Q.checkDecision(asTech, post, config).join(), /written as the tech \("I"\)/);
  const noNo = { ...decision, text: { body: decision.text.body.replace(', or NO if not right now', '') } };
  assert.match(Q.checkDecision(noNo, post, config).join(), /YES or NO/);
  const techEmail = { ...decision, email: { intro: ['Hi Pat,', 'I found droppings in your crawl space.'], closing: ['Thanks!', 'Dustin'] } };
  const errs = Q.checkDecision(techEmail, post, config).join();
  assert.match(errs, /email is written as the tech/);
  assert.match(errs, /The Catchy Pest Solutions team/);
  const good = { ...decision, email: { intro: ['Hi Pat,', 'During your service Friday, your technician, Dustin, found droppings.'], closing: ['Just reply YES to this email or our text.', 'The Catchy Pest Solutions team'] } };
  assert.deepEqual(Q.checkDecision(good, post, config), []);
  assert.equal(Q.checkedSentence(['termites'], 'the visit', 'Dustin'), "During the visit, Dustin didn't see any signs of termites.");
});

test('customers with an active plan: no contract and no +$50; others keep the 12-month plan (Daniel, Nov 24)', () => {
  const active = { ...post, plans: pricing.analyzeServices([svc('GPCONETIME', 'CSC_ACTIVE')], config, { todayDate: '2026-11-24' }) };
  const m = Q.quoteModel(decision, active, config, { today: '2026-11-24' });
  assert.equal(m.noCommitment, true);
  assert.equal(m.price.noAnnualInitial, undefined);
  for (const line of [m.planLine, m.detailsLine, m.termsLine, m.priceOffice]) {
    assert.doesNotMatch(line, /12-month|annual/);
    assert.match(line, /cancel anytime/);
  }
  const inspection = Q.quoteModel(decision, post, config, { today: '2026-11-24' });
  assert.equal(inspection.noCommitment, false);
  assert.match(inspection.planLine, /12-month plan/);
  // One plan only (2027): no no-annual-commitment option anywhere.
  assert.equal(inspection.termsLine, '12-month plan, billed every 4 weeks.');
  for (const line of [inspection.detailsLine, inspection.priceOffice]) assert.doesNotMatch(line, /annual commitment/i);
  // The credit date in the text has to be the real one.
  const dated = { ...decision, text: { body: decision.text.body.replace('(details in the picture).', '(details in the picture). Your $247 credit is good through Feb 4.') } };
  const all = [post];
  assert.deepEqual(Q.checkQuoteMessages(dated, post, config, [dated], all, { today: '2026-11-06' }).filter((e) => /good through/.test(e)), []);
  const wrong = { ...dated, text: { body: dated.text.body.replace('Feb 4', 'Feb 9') } };
  assert.match(Q.checkQuoteMessages(wrong, post, config, [wrong], all, { today: '2026-11-06' }).join(), /it's Feb 4/);
});

test('a plan serviced at another property does not cover the visited home (Aaron, Nov 30)', () => {
  const azalea = { address: '35 Azalea Dr', city: 'Asheville', postalCode: '28805', latitude: 35.58499, longitude: -82.49201 };
  const sleepy = { address: '21 Sleepy Hollow Dr', city: 'Asheville', postalCode: '28805', latitude: 35.60634, longitude: -82.49991 };
  const services = [
    svc('RODENT', 'CSC_ACTIVE', { serviceId: '20057', customerId: '18288' }),
    svc('TERMSRV', 'CSC_ACTIVE', { serviceId: '21867', customerId: '18288' }),
  ];
  const appointments = [
    { serviceId: '20057', customerId: '18288', serviceAddress: azalea },
    { serviceId: '21867', customerId: '18288', serviceAddress: sleepy },
  ];
  const a = pricing.analyzeServices(services, config, { appointments, visitAddress: sleepy });
  assert.equal(a.covered.critter, undefined);
  assert.ok(a.covered.termite);
  assert.deepEqual(a.elsewhere.map((e) => [e.plan, e.address]), [['critter', '35 Azalea Dr, Asheville']]);
  assert.equal(pricing.priceFor('critter', a, config).tier, 'other_plan'); // still 50% off
  // Visiting the Azalea house, Critter Control covers it.
  assert.ok(pricing.analyzeServices(services, config, { appointments, visitAddress: azalea }).covered.critter);
  // No appointments to tell from, or no visit address: assume it covers (old behavior).
  assert.ok(pricing.analyzeServices(services, config, { visitAddress: sleepy }).covered.critter);
  assert.ok(pricing.analyzeServices(services, config, { appointments }).covered.critter);
  // Same house written differently still matches.
  assert.ok(pricing.sameProperty({ address: '21 Sleepy Hollow Dr.', postalCode: '28805' }, sleepy));
});

test('same house written different ways; different houses on one account (Nov 30)', () => {
  const sleepy = { address: '21 Sleepy Hollow Dr', city: 'Asheville', postalCode: '28805', latitude: 35.60634, longitude: -82.49991 };
  assert.ok(pricing.sameProperty('21 Sleepy Hollow Drive, Asheville, NC', sleepy));
  assert.ok(pricing.sameProperty('21 sleepy hollow dr.', sleepy));
  assert.ok(!pricing.sameProperty('35 Azalea Dr, Asheville, NC', sleepy));
  assert.ok(pricing.sameProperty(null, sleepy)); // unknown: assume the same house
  assert.equal(pricing.normStreet('18 East Owl Creek Lane, Fairview, NC'), '18 e owl creek ln');
});

test('an open quote for the customer\'s other house does not block this one (Nov 30)', () => {
  const sleepy = { address: '21 Sleepy Hollow Dr', city: 'Asheville' };
  const log = (lead, plan, more) => parseOfferLog({ subject: '[INSPECTION FINDINGS] Text', content: `Plan key: ${plan}\n${more}Credit good through: 2027-02-26\nQuote date: 2026-11-28\nLead: ${lead}\n`, communicationId: lead });
  const azalea = log('9.1:critter', 'critter', 'Property: 35 Azalea Dr, Asheville, NC\n');
  assert.equal(azalea.address, '35 Azalea Dr, Asheville, NC');
  assert.equal(azalea.lead, '9.1:critter');
  // Older entries: the street from the email subject.
  const old = parseOfferLog({ subject: '[INSPECTION FINDINGS] Email', content: 'Plan key: signature\nCredit good through: 2027-02-26\nLead: 9.2:signature\nSubject: What your technician found at 21 Sleepy Hollow Dr\n' });
  assert.equal(old.address, '21 Sleepy Hollow Dr');
  const row = (id, plan) => ({ 'Customer ID': '18288', Status: 'quoted', 'Credit good through': '2027-02-26', 'Visit date': '2026-11-27', 'Post ID': `${id}:${plan}` });
  const sheetRows = [row('9.1', 'critter'), row('9.2', 'signature'), row('9.3', 'termite')];
  const { here, elsewhere } = openOffers({ offers: [azalea, old], sheetRows, customerId: '18288', postTs: '5.5', today: '2026-11-30', test: false, visitAddress: sleepy });
  assert.deepEqual(elsewhere.map((o) => o.plan), ['critter']);
  // signature from Briostack (this house) + termite from a sheet row with no Briostack entry (house unknown, still counts).
  assert.deepEqual(here.map((o) => [o.source, o.plan]), [['briostack', 'signature'], ['sheet', 'termite']]);
});

test('an old Text log with no address takes the house from its Email log (Dec 8)', () => {
  const aspen = { address: '39 Great Aspen Way', city: 'Black Mountain' };
  const entry = (subject, more) => parseOfferLog({ subject, content: `Plan key: termite\nCredit good through: 2027-02-22\nQuote date: 2026-11-24\nLead: 7.1:termite\n${more}` });
  const text = entry('[INSPECTION FINDINGS] Text', '');
  const email = entry('[INSPECTION FINDINGS] Email', 'Subject: What I found at 54 Hyder Ln\n');
  assert.equal(text.address, null);
  const { here, elsewhere } = openOffers({ offers: [text, email], sheetRows: [], customerId: '13570', postTs: '5.5', today: '2026-12-08', test: false, visitAddress: aspen });
  assert.deepEqual(here, []);
  assert.deepEqual(elsewhere.map((o) => o.address), ['54 Hyder Ln', '54 Hyder Ln']);
  // A Text log with no Email sibling still counts at every house.
  assert.equal(openOffers({ offers: [text], sheetRows: [], customerId: '13570', postTs: '5.5', today: '2026-12-08', test: false, visitAddress: aspen }).here.length, 1);
});

test('two houses of one customer: separate texts, emails and tasks (Nov 30)', () => {
  const at = (ts, street) => ({ ...post, ts, customer: { ...post.customer, id: '18288', street, serviceAddress: `${street}, Asheville, NC` } });
  const posts = [at('3.1', '21 Sleepy Hollow Dr'), at('3.2', '35 Azalea Dr'), at('3.3', '21 Sleepy Hollow Drive')];
  const d = (ts, plan) => ({ ...decision, ts, plan });
  const groups = Q.customerGroups([d('3.1', 'critter'), d('3.2', 'critter'), d('3.3', 'termite')], posts);
  assert.equal(groups.get('3.1:critter').group.length, 2); // Sleepy Hollow: critter + termite together
  assert.equal(groups.get('3.2:critter').group.length, 1); // Azalea on its own
  assert.equal(groups.get('3.2:critter').primary, true);
  assert.notEqual(Q.propertyKey(posts[0]), Q.propertyKey(posts[1]));
  assert.equal(Q.propertyKey(posts[0]), Q.propertyKey(posts[2]));
});

test('customers see the regular price struck through and the discount in words, not a "credit" (Daniel, Dec 2)', () => {
  const m = Q.quoteModel(decision, post, config, { today: '2026-11-06' });
  assert.deepEqual([m.wasPrice, m.initial, m.offerLine], ['$347', '$100', '$247 off for your visit']);
  const club = { ...post, plans: pricing.analyzeServices([svc('GPCONETIME', 'CSC_ACTIVE')], config) };
  const termite = { ts: '1.1', action: 'quote', findings: ['wood_to_ground'], plan: 'termite', headline: 'x', found: ['x'] };
  const t = Q.quoteModel(termite, club, config, { today: '2026-11-06' });
  // Current customers: 40% off the no-contract price, struck through.
  assert.deepEqual([t.wasPrice, t.initial, t.offerLine], ['$747', '$448', '40% off for current customers']);
  const large = Q.quoteModel({ ...termite, homeSize: 'L' }, club, config, { today: '2026-11-06' });
  assert.deepEqual([large.wasPrice, large.initial, large.offerLine], ['$847', '$508', '40% off for current customers']);
  const back = Q.quoteModel(termite, { ...post, plans: pricing.analyzeServices([], config) }, config, { today: '2026-11-06' });
  assert.deepEqual([back.wasPrice, back.initial, back.offerLine], ['$697', '$628', '10% off for returning customers']);
  // The text may say the regular price ("normally $747"), but not the credit amount.
  assert.equal(Q.checkTextPrice('for $448 (normally $747)', t), null);
  assert.match(Q.checkTextPrice('for $448. Your $299 credit is good through Feb 4.', t), /isn't this quote: \$299/);
});

test('an answered question closes its "waiting" row once the quote is written', () => {
  const { answeredRows } = require('../send');
  const posts = [
    { ts: '5.1', sheetRows: [{ 'Post ID': '5.1:none', Status: 'waiting', Notes: 'asked where' }] },
    { ts: '5.2', sheetRows: [{ 'Post ID': '5.2:none', Status: 'waiting', Notes: 'asked which customer' }] },
  ];
  const rows = [{ 'Post ID': '5.1:critter', Status: 'quoted' }, { 'Post ID': '5.2:none', Status: 'waiting' }];
  const out = answeredRows(rows, posts);
  assert.equal(out.length, 1); // 5.2 asked again: its row is rewritten as waiting, not closed
  assert.deepEqual([out[0]['Post ID'], out[0].Status], ['5.1:none', 'answered']);
  assert.match(out[0].Notes, /^asked where \(answered/);
});

test("route check: each tech's customers today with an open quote, minus the plan they're getting today", () => {
  const { techMessages } = require('../route-quotes');
  const [aaron] = Object.entries(config.technicians).find(([, t]) => t.name === 'Aaron');
  const appt = (customerId, serviceCategoryId, extra = {}) => ({ customerId, serviceCategoryId, primaryTechnicianId: '15783', statusId: 'SVC_TICK_OPEN', customerFirstName: 'Pat', customerLastName: `Sample${customerId}`, serviceAddress: { address: `${customerId} Test Ln` }, ...extra });
  const row = (id, plan, extra = {}) => ({ 'Customer ID': id, Status: 'quoted', Plan: plan === 'termite' ? 'Carolina TermiteShield' : 'HomeShield Critter Control', Quote: '399', 'Visit date': '2026-11-20', 'Credit good through': '2027-02-18', 'Post ID': `9.${id}:${plan}`, ...extra });
  const rows = [row('1', 'termite'), row('2', 'termite'), row('3', 'critter', { 'Credit good through': '2026-11-30' }), row('4', 'critter', { Status: 'waiting' })];
  const appointments = [appt('1', 'GPCONETIME'), appt('2', 'TERMSRV'), appt('3', 'GPCONETIME'), appt('4', 'GPCONETIME'), appt('1', 'GPCONETIME', { statusId: 'NOT_HAPPENING' }), appt('5', 'GPCONETIME', { primaryTechnicianId: '1' })];
  const msgs = techMessages({ appointments, rows, config, today: '2026-12-02' });
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].slackUser, aaron);
  assert.equal(msgs[0].channel, aaron); // a DM from Daniel to the tech
  assert.deepEqual(msgs[0].customers.map((c) => c.customerId), ['1']); // 2: getting TermiteShield today; 3: expired; 4: not sent
  assert.match(msgs[0].text, /Pat Sample1, 1 Test Ln: TermiteShield \$399 \(quoted Nov 20, open until Feb 18\)/);
});

// Version 2.0 (Daniel, Dec 7): encapsulation findings book an in-person
// visit (action "upsell"), no plan covers them, 180 days between.
test('encapsulation findings: action upsell, any plan or Catchy Club, not twice in 180 days', () => {
  const up = { ts: '1.1', action: 'upsell', findings: ['moisture_over_20', 'fungi_mold'], plan: 'encapsulation', found: ['x'] };
  assert.deepEqual(Q.checkDecision(up, post, config), []);
  const club = { ...post, checks: { covered: { signature: 'Catchy Club', critter: 'Catchy Club', termite: 'Catchy Club' }, catchyClub: true, priorOfferPlans: [] } };
  assert.deepEqual(Q.checkDecision(up, club, config), []);
  assert.match(Q.checkDecision({ ...up, action: 'quote' }, post, config).join(' '), /use action "upsell"/);
  assert.match(Q.checkDecision({ ...up, plan: undefined }, post, config).join(' '), /upsell needs "plan"/);
  assert.match(Q.checkDecision({ ...up, findings: ['termites'], plan: 'termite' }, post, config).join(' '), /only for encapsulation/);
  const repeat = { ...post, checks: { covered: {}, priorOfferPlans: ['encapsulation'] } };
  assert.match(Q.checkDecision(up, repeat, config).join(' '), /already sent to the office.*180 days/);
  const rows = [
    { 'Customer ID': '42', Status: 'task for office', 'Visit date': '2026-08-01', 'Post ID': '9.9:encapsulation' },
    { 'Customer ID': '42', Status: 'task for office', 'Visit date': '2026-05-01', 'Post ID': '8.8:encapsulation' },
  ];
  const { here } = openOffers({ offers: [], sheetRows: rows, customerId: '42', postTs: '5.5', today: '2026-12-07', test: false, visitAddress: null, upsells: config.upsells });
  assert.deepEqual(here.map((o) => [o.plan, o.quoted, o.until]), [['encapsulation', '2026-08-01', '2027-01-28']]);
});

test('upsell task and sheet row', () => {
  const { groupTask, sheetRow } = require('../send');
  const up = { ts: '1.1', action: 'upsell', findings: ['fungi_mold'], plan: 'encapsulation', found: ['Mold on the crawl space joists.'] };
  const { title, description } = groupTask([{ decision: up, post, model: null, results: {}, action: 'upsell', sentAtMs: 0 }], { test: false });
  assert.equal(title, 'Book Encapsulation visit (inspection finding) — Pat Sample');
  assert.match(description, /book an in-person visit/);
  const row = sheetRow({ decision: up, post, status: 'task for office', counted: true, bonus: 3, config });
  assert.deepEqual([row.Plan, row.Finding, row['Post ID']], ['Crawl space encapsulation (in-person visit)', 'Fungi/mold', '1.1:encapsulation']);
});

test('ROI: a service in the quoted plan created after the visit is a sale (Dec 8)', () => {
  const roi = require('../roi');
  const row = (id, plan, status, visit, bonus, tech = 'Aaron W') => ({ 'Customer ID': id, Customer: `C${id}`, 'Post ID': `${id}.1:${plan}`, Status: status, 'Visit date': visit, Bonus: bonus, Tech: tech });
  const rows = [row('1', 'critter', 'quoted', '2026-11-20', '$4'), row('1', 'critter', 'quoted', '2026-11-25', '$2'), row('2', 'termite', 'task for office', '2026-11-20', '$2'), row('3', 'none', 'not counted', '2026-11-20', '$0')];
  const leads = roi.leadsFrom(rows);
  assert.deepEqual(leads.map((l) => [l.customerId, l.plan, l.visit]), [['1', 'critter', '2026-11-20'], ['2', 'termite', '2026-11-20']]);
  const svc = (sid, cat, created, status = 'CSC_ACTIVE', initial = 324) => ({ serviceId: sid, serviceCategoryId: cat, createdDate: `${created}T10:00:00.000-07:00`, statusId: status, initialAmount: initial, serviceContract: { firstYearValue: initial + 300 } });
  const appt = (sid, date, statusId) => ({ serviceId: sid, appointmentDate: date, statusId });
  // An older plan, a cancelled one and another plan don't count; the new Critter service does.
  const services = [svc('9', 'RODENT', '2026-01-01'), svc('10', 'RODENT', '2026-11-22', 'CSC_CANCELLED'), svc('11', 'TERMSRV', '2026-11-22'), svc('12', 'RODENT', '2026-11-23')];
  const sale = roi.matchSale(leads[0], services, [appt('12', '2026-11-30', 'SVC_TICK_COMPLETED')], config);
  assert.deepEqual([sale.serviceId, sale.status, sale.initial, sale.firstYear], ['12', 'completed', 324, 624]);
  assert.equal(roi.matchSale(leads[0], services, [appt('12', '2026-12-30', 'SVC_TICK_SCHEDULED')], config).status, 'scheduled');
  assert.equal(roi.matchSale(leads[1], [svc('11', 'TERMSRV', '2026-11-19')], [], config), null); // before the visit
  leads[0].sale = sale;
  leads[1].sale = null;
  const s = roi.summarize({ rows, leads, today: '2026-12-09' });
  assert.deepEqual([s.bonuses, s.sold, s.completed, s.revenue.total], [8, 1, 1, 324]);
  assert.equal(s.roiTotal, (324 - 8) / 8);
  assert.match(roi.markdown(s, [leads[0]]), /Positive: \$324 in upsell sales vs \$8 in tech bonuses/);
});

test('remediation visits: which decisions book one, and which scope', () => {
  const Rem = require('../lib/remediation');
  assert.deepEqual(Rem.scopesOf({ action: 'upsell', plan: 'encapsulation', findings: ['moisture_over_20', 'fungi_mold'] }, config), ['encapsulation']);
  assert.deepEqual(Rem.scopesOf({ action: 'quote', plan: 'critter', findings: ['rodent_droppings'] }, config), ['exclusion']);
  assert.deepEqual(Rem.scopesOf({ action: 'quote', plan: 'critter', findings: ['yard_burrows'], alsoPosts: [{ ts: '2', findings: ['rodent_droppings'] }] }, config), ['exclusion']);
  assert.deepEqual(Rem.scopesOf({ action: 'quote', plan: 'critter', findings: ['yard_burrows'] }, config), []);
  // Bats: a Bat Remediation visit (the rep quotes it in the remediation quote app).
  assert.deepEqual(Rem.scopesOf({ action: 'upsell', plan: 'bat', findings: ['bats'] }, config), ['bat']);
  // Office tasks and skips book nothing.
  assert.deepEqual(Rem.scopesOf({ action: 'custom_quote', plan: 'critter', findings: ['rodent_droppings'] }, config), []);
  assert.deepEqual(Rem.scopesOf({ action: 'skip', findings: ['rodent_droppings'] }, config), []);
});

test('remediation visit date: 2 business days after the visit, never before the next business day', () => {
  const Rem = require('../lib/remediation');
  const config = { ...cfgBase, remediation: { ...cfgBase.remediation, bookFrom: null } };
  assert.equal(Rem.visitDate('2026-12-07', '2026-12-08', config), '2026-12-09'); // Mon -> Wed
  assert.equal(Rem.visitDate('2026-12-10', '2026-12-11', config), '2026-12-14'); // Thu -> Mon
  assert.equal(Rem.visitDate('2026-12-05', '2026-12-07', config), '2026-12-08'); // Sat -> Tue
  assert.equal(Rem.visitDate('2026-12-01', '2026-12-08', config), '2026-12-09'); // late: next business day
  assert.equal(Rem.visitDate('2026-12-22', '2026-12-23', config), '2026-12-28'); // skips Christmas
});

test('remediation visit date: before bookFrom (Jan 4, 2027) it goes on Jan 4-8, spread by customer ID', () => {
  const Rem = require('../lib/remediation');
  assert.equal(cfgBase.remediation.bookFrom, '2027-01-04');
  assert.equal(Rem.visitDate('2026-12-16', '2026-12-17', cfgBase, '19995'), '2027-01-04'); // 19995 % 5 = 0
  assert.equal(Rem.visitDate('2026-12-16', '2026-12-17', cfgBase, '19997'), '2027-01-06');
  assert.equal(Rem.visitDate('2026-12-16', '2026-12-17', cfgBase, 16109), '2027-01-08');
  assert.equal(Rem.visitDate('2026-12-29', '2026-12-30', cfgBase, '19996'), '2027-01-04'); // Dec 30 + Jan 4 (Dec 31, Jan 1 off): on bookFrom, normal timing
  assert.equal(Rem.visitDate('2027-01-04', '2027-01-05', cfgBase, '19999'), '2027-01-06'); // on or after: normal timing
});

test('remediation visit: instructions say why and what to quote; booking checks for an existing visit first', async () => {
  const Rem = require('../lib/remediation');
  const p = { ...post, link: 'https://slack/p1', tech: { name: 'Aaron', fullName: 'Aaron W' }, visit: { date: '2026-12-07', categoryName: 'HomeShield Signature', serviceAddress: { address: '180 Maple Dr', city: 'Asheville', stateOrProvince: 'NC', postalCode: '28805', countryCode: 'USA' } } };
  const items = [
    { decision: { action: 'quote', plan: 'critter', findings: ['rodent_droppings'], found: ['Mouse droppings along the crawl space sill on the back side.'] }, post: p, scopes: ['exclusion'], quote: 'HomeShield Critter Control ($224)', links: ['https://slack/p1'] },
    { decision: { action: 'upsell', plan: 'encapsulation', findings: ['moisture_over_20'], found: ['Joists at 24% under the kitchen.'] }, post: p, scopes: ['encapsulation'], links: ['https://slack/p2'] },
  ];
  const text = Rem.instructions(items, config, { today: '2026-12-08' });
  assert.match(text, /Aaron W found droppings on 2026-12-07/);
  assert.match(text, /Mouse droppings along the crawl space sill/);
  assert.match(text, /already sent a HomeShield Critter Control \(\$224\) quote/);
  assert.match(text, /1\. Whole-home exclusion[\s\S]*2\. Crawl space encapsulation/);
  assert.match(text, /quote them all on the same visit/);
  assert.match(text, /https:\/\/slack\/p2/);

  // The service gets the short version: Briostack takes at most 255 characters.
  const short = Rem.shortInstructions(items, config, { today: '2026-12-08' });
  assert.ok(short.length <= 255, short);
  assert.match(short, /^INSPECTION & QUOTE \(booked 2026-12-08\): Aaron W found droppings, moisture over 20%/i);
  assert.match(short, /Quote: whole-home exclusion \+ crawl space encapsulation/);
  const { service, appointment } = Rem.payloads({ customerId: '19696', address: p.visit.serviceAddress, date: '2026-12-09', text: short }, config);
  assert.deepEqual([service.serviceCategoryId, service.preferredTechnicianId, service.initialServiceInstructions === short, service.regularServiceInstructions === short], ['12509', undefined, true, true]);
  assert.equal(service.initialAmount, undefined); // read-only in the API
  // Unassigned: the office drags open appointments onto the schedule (Daniel, Dec 15).
  assert.deepEqual([appointment.appointmentTypeId, appointment.appointmentName, appointment.primaryTechnicianId, appointment.appointmentDate], ['13028', 'Inspection & Quote', undefined, '2026-12-09']);

  const calls = [];
  const fake = (existing) => ({
    getServices: async () => existing,
    getService: async (_c, sid) => ({ serviceId: sid, serviceAddress: { address: '180 Maple Drive', city: 'Asheville' } }),
    createService: async (_c, body) => (calls.push(['service', body]), { serviceId: '900' }),
    createServiceAppointment: async (_c, sid, body) => (calls.push(['appointment', sid, body]), { appointmentId: '901' }),
  });
  const args = { customerId: '19696', address: p.visit.serviceAddress, date: '2026-12-09', text, today: '2026-12-08' };
  assert.deepEqual(await Rem.book(fake([]), args, config), { status: 'booked', serviceId: '900', appointmentId: '901', date: '2026-12-09' });
  assert.deepEqual(calls.map((c) => c[0]), ['service', 'appointment']);
  assert.equal(calls[1][2].serviceId, '900');
  // A 12509 service at this home in the last 180 days (any status): no new visit.
  calls.length = 0;
  const prior = await Rem.book(fake([{ serviceId: '800', serviceCategoryId: '12509', createdDate: '2026-10-01T10:00:00-06:00', statusId: 'CSC_SCRATCH' }]), args, config);
  assert.deepEqual([prior.status, prior.serviceId, calls.length], ['exists', '800', 0]);
  // Older than 180 days, or another category: book.
  assert.equal((await Rem.book(fake([{ serviceId: '700', serviceCategoryId: '12509', createdDate: '2026-04-01T10:00:00-06:00' }, { serviceId: '701', serviceCategoryId: 'RODENT', createdDate: '2026-12-01T10:00:00-06:00' }]), args, config)).status, 'booked');
  assert.equal((await Rem.book(fake([]), { ...args, address: { address: '1 Elm' } }, config)).status, 'failed');
});

test('weekly minimum: 3 counted findings per day worked, Thursday-Wednesday, from Dec 10', () => {
  const M = require('../lib/minimum');
  assert.deepEqual(M.weekOf('2026-12-14'), { start: '2026-12-10', end: '2026-12-16' });
  assert.deepEqual(M.weekOf('2026-12-10'), { start: '2026-12-10', end: '2026-12-16' });
  assert.equal(M.applies({ start: '2026-12-03' }, config), false);
  assert.equal(M.applies({ start: '2026-12-10' }, config), true);
  const rows = [
    { Tech: 'Aaron W', 'Visit date': '2026-12-10', Finding: 'Carpenter bees; Hornet nest', Bonus: '6' },
    { Tech: 'Aaron W', 'Visit date': '2026-12-11', Finding: 'Quote request', Bonus: '2' },
    { Tech: 'Aaron W', 'Visit date': '2026-12-11', Finding: 'Termites', Bonus: '0' }, // no bonus: doesn't count
    { Tech: 'Aaron W', 'Visit date': '2026-12-17', Finding: 'Termites', Bonus: '10' }, // next week
    { Tech: 'Max R.', 'Visit date': '2026-12-12', Finding: 'Droppings', Bonus: '4' },
  ];
  assert.deepEqual(M.countedFindings(rows, '2026-12-10', '2026-12-16'), { 'Aaron W': 3, 'Max R.': 1 });
  const techs = Object.values(config.technicians);
  const appts = [
    { statusId: 'SVC_TICK_COMPLETED', primaryTechnicianId: '15783', appointmentDate: '2026-12-10' },
    { statusId: 'SVC_TICK_COMPLETED', primaryTechnicianId: '15783', appointmentDate: '2026-12-10' },
    { statusId: 'SVC_TICK_COMPLETED', primaryTechnicianId: '15783', appointmentDate: '2026-12-11' },
    { statusId: 'SVC_TICK_CANCELLED', primaryTechnicianId: '15783', appointmentDate: '2026-12-12' },
    { statusId: 'SVC_TICK_COMPLETED', primaryTechnicianId: '15990', appointmentDate: '2026-12-12' }, // Sidney's other ID
  ];
  assert.deepEqual(M.daysWorked(appts, techs), { 15783: 2, 15724: 1 });
  const res = M.evaluate({ rows, techs, week: M.weekOf('2026-12-10'), worked: { 15783: 5, 17907: 0 }, config });
  const aaron = res.find((x) => x.tech === 'Aaron W');
  assert.deepEqual([aaron.counted, aaron.days, aaron.required, aaron.met, aaron.short], [3, 5, 15, false, 12]);
  assert.equal(res.find((x) => x.tech === 'Max R.').met, true); // no days worked: nothing required
  const dm = M.missedMessage({ ...aaron, name: 'Aaron' }, M.weekOf('2026-12-10'), { danielSlackUserId: 'U09LQDUPQTC', wouldHaveBeen: 8 });
  assert.match(dm, /3 counted\* over 5 days worked/);
  assert.match(dm, /\*15\* for your week \(12 short\)/);
  assert.match(dm, /no findings bonus this week \(it would have been \$8\), and a write-up\. <@U09LQDUPQTC>/);
  assert.match(M.routeLine({ counted: 4, daysSoFar: 3, week: M.weekOf('2026-12-12') }, config), /4 counted\. You need 9 through today \(3 a day × 3 days\): \*5 more\*/);
  assert.match(M.routeLine({ counted: 10, daysSoFar: 3, week: M.weekOf('2026-12-12') }, config), /on track/);
});

test('Thursday summary: a tech under the minimum shows $0 and gets a DM', () => {
  const { summarize, message } = require('../payroll');
  const window = { start: '2026-12-10', end: '2026-12-16' };
  const rows = [
    { Tech: 'Aaron W', 'Visit date': '2026-12-10', Finding: 'Termites', Bonus: '10', Counted: 'yes', Customer: 'A' },
    ...Array.from({ length: 15 }, (_, i) => ({ Tech: 'Max R.', 'Visit date': '2026-12-11', Finding: 'Hornet nest', Bonus: '2', Counted: 'yes', Customer: `M${i}` })),
  ];
  const list = summarize(rows, Object.values(config.technicians), window, { 15783: 5, 17907: 5 }, config);
  const aaron = list.find((t) => t.tech === 'Aaron W');
  const max = list.find((t) => t.tech === 'Max R.');
  assert.deepEqual([aaron.total, aaron.earned, aaron.minimum.met], [0, 10, false]);
  assert.deepEqual([max.total, max.minimum.met], [30, true]);
  const md = message(list, window, 'https://sheet', false);
  assert.match(md, /Aaron W: \*\$0\*.*findings 1 of 15 ❌ missed the minimum: \$0 \(would have been \$10\)/);
  assert.match(md, /Max R\.: \*\$30\*.*findings 15 of 15 ✅/);
  // Before Dec 10 the minimum doesn't apply.
  const early = summarize(rows, Object.values(config.technicians), { start: '2026-12-03', end: '2026-12-09' }, { 15783: 5 }, config);
  assert.equal(early.find((t) => t.tech === 'Aaron W').minimum, undefined);
});

test('ROI: remediation leads match a priced 12509 service, never the routine\'s $0 Inspection & Quote', () => {
  const roi = require('../roi');
  const rows = [
    { 'Post ID': '1.1:critter', 'Customer ID': '50', Customer: 'Pat', Tech: 'Aaron W', 'Visit date': '2026-12-09', Status: 'quoted', Finding: 'Droppings', Bonus: '4', Quote: '224' },
    { 'Post ID': '1.2:encapsulation', 'Customer ID': '51', Customer: 'Lee', Tech: 'Max R.', 'Visit date': '2026-12-09', Status: 'task for office', Finding: 'Moisture over 20%', Bonus: '4' },
    { 'Post ID': '1.3:critter', 'Customer ID': '52', Customer: 'Old', Tech: 'Max R.', 'Visit date': '2026-12-01', Status: 'quoted', Finding: 'Droppings', Bonus: '4' }, // before the visits began
  ];
  const leads = roi.leadsFrom(rows, config);
  assert.deepEqual(leads.map((l) => `${l.customerId}:${l.plan}`), ['50:critter', '50:exclusion', '51:encapsulation', '52:critter']);
  const visit = { serviceId: '1', serviceCategoryId: '12509', createdDate: '2026-12-09T10:00:00-07:00', statusId: 'CSC_PENDING', initialAmount: 0, regularAmount: 0, serviceContract: { contractValue: 0 } };
  const job = { serviceId: '2', serviceCategoryId: '12509', createdDate: '2026-12-20T10:00:00-07:00', statusId: 'CSC_ACTIVE', initialAmount: 3200, serviceContract: { contractValue: 3200 } };
  const ex = leads.find((l) => l.plan === 'exclusion');
  assert.equal(roi.matchSale(ex, [visit], [], config), null);
  assert.deepEqual([roi.matchSale(ex, [visit, job], [], config).serviceId, roi.matchSale(ex, [visit, job], [], config).initial], ['2', 3200]);
  assert.equal(roi.matchSale(leads.find((l) => l.plan === 'encapsulation'), [visit, job], [], config).serviceId, '2');
});

test('standing water is retired (Dec 9): refused on a decision, skip allowed, not on the route list', () => {
  const up = { ts: '1.1', action: 'upsell', findings: ['moisture_over_20', 'standing_water'], plan: 'encapsulation', found: ['Reading 26% on the joists, water pooled under the barrier.'] };
  assert.match(Q.checkDecision(up, post, config).join(), /"standing_water" was retired.*moisture reading or the mold/);
  assert.deepEqual(Q.checkDecision({ ts: '1.1', action: 'skip', findings: ['standing_water'], techMessage: "Didn't count: standing water isn't a separate finding now." }, post, config), []);
  assert.equal(config.findings.find((f) => f.key === 'standing_water').techList, false);
  // Old sheet rows still read, and past bonuses stand.
  assert.equal(pricing.bonusFor(['standing_water'], {}, config).total, 3);
});
