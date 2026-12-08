const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const C = require('../lib/commission');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const period = C.payPeriod({ today: '2026-11-19' });

test('pay period: Thursday run covers Friday-Thursday', () => {
  assert.deepEqual([period.from, period.thru, period.label], ['2026-11-13', '2026-11-19', 'Fri Nov 13 – Thu Nov 19']);
});

test('pay period: holiday week run a day early (Wednesday) covers Friday-Wednesday', () => {
  const p = C.payPeriod({ today: '2026-11-25' });
  assert.deepEqual([p.from, p.thru], ['2026-11-20', '2026-11-25']);
  assert.deepEqual([C.payPeriod({ today: '2026-11-24', thru: '2026-11-25' }).from], ['2026-11-20']);
});

test('pay period: a Friday needs --from', () => {
  assert.throws(() => C.payPeriod({ today: '2026-11-20' }), /Friday/);
  assert.equal(C.payPeriod({ today: '2026-11-20', from: '2026-11-13' }).from, '2026-11-13');
});

test('durations and clock times', () => {
  assert.equal(C.parseDuration('8h 22m'), 502);
  assert.equal(C.parseDuration('47m'), 47);
  assert.equal(C.parseDuration('8:05'), 485);
  assert.equal(C.parseDuration('–'), null);
  assert.equal(C.parseClock('12:44pm') - C.parseClock('8:05am'), 279);
});

const v = (o) => ({ statusId: 'SVC_TICK_COMPLETED', appointmentTypeName: 'Regular', serviceCategoryName: 'HomeShield - Signature Pest Control', customerFirstName: 'Pat', customerLastName: 'Lee', tca: 0, sca: 0, ...o });

const visits = [
  v({ appointmentId: '1', appointmentDate: '2026-11-13', primaryTechnicianId: '17907', tca: 442 }),
  v({ appointmentId: '2', appointmentDate: '2026-11-13', primaryTechnicianId: '15724', tca: 960, appointmentTypeName: 'Initial', sca: 341.8, salesRepId: '16195' }),
  v({ appointmentId: '3', appointmentDate: '2026-11-13', primaryTechnicianId: '12883', tca: 85, appointmentTypeName: 'Inspection / Consultation', serviceCategoryName: 'Inspection / Consultation', sca: 146.76, salesRepId: '16635' }),
  v({ appointmentId: '4', appointmentDate: '2026-11-16', primaryTechnicianId: '15724', tca: 100, appointmentTypeName: 'Initial / One Time Visit', serviceCategoryName: 'One Time Service ', sca: 147.75, salesRepId: '16635' }),
  v({ appointmentId: '5', appointmentDate: '2026-11-16', primaryTechnicianId: '15724', tca: 500, statusId: 'SVC_TICK_CANCELLED' }),
  v({ appointmentId: '6', appointmentDate: '2026-11-16', primaryTechnicianId: '17907', statusId: 'SVC_TICK_ACTIVE' }),
  v({ appointmentId: '7', appointmentDate: '2026-11-16', primaryTechnicianId: '18677', statusId: 'SVC_TICK_ACTIVE', appointmentTypeName: 'Place Holder' }),
  v({ appointmentId: '8', appointmentDate: '2026-11-16', primaryTechnicianId: '15724', appointmentTypeName: 'Initial', serviceCategoryName: 'Wildlife / Rodent Trapping Service' }),
  v({ appointmentId: '9', appointmentDate: '2026-11-17', primaryTechnicianId: '99999', primaryTechnicianFirstName: 'New', primaryTechnicianLastName: 'Tech', tca: 50 }),
];

test('summarize: every completed visit counts for the tech; Daniel, cancelled and open visits do not', () => {
  const s = C.summarize(visits, config, period);
  const by = Object.fromEntries(s.techs.map((t) => [t.name, t.production]));
  assert.equal(by['Max R.'], 442);
  assert.equal(by['Sidney M.'], 1060);
  assert.equal(s.teamProduction, 1502);
  assert.equal(s.ignoredVisits, 1);
  assert.ok(s.flags.some((f) => /Still open.*Max R\./.test(f)));
  assert.ok(!s.flags.some((f) => /Still open.*Place Holder/.test(f)));
  assert.ok(s.flags.some((f) => /New Tech \(Briostack ID 99999\).*NOT in the team production/.test(f)));
  assert.ok(s.flags.some((f) => /1 initial visit\(s\) with \$0 sales commissionable have no sales rep/.test(f)));
});

test('summarize: office commission is 4% of sales commissionable on initial types, by the service sales rep, whoever the tech', () => {
  const s = C.summarize(visits, config, period);
  const by = Object.fromEntries(s.office.map((r) => [r.name, r]));
  assert.equal(by['Shelley'].sales, 341.8);
  assert.equal(by['Shelley'].commission, 13.67);
  assert.equal(by['Steve B'].sales, 294.51);
  assert.equal(by['Steve B'].commission, 11.78);
  assert.deepEqual(by['Steve B'].initials.map((l) => l.appointmentId), ['3', '4']);
});

test('summarize: office commission counts the one sale type per service category (Nov 26, 2026)', () => {
  const sales = [
    v({ appointmentId: 't1', appointmentDate: '2026-11-23', primaryTechnicianId: '15724', tca: 210, appointmentTypeName: 'Treatment', serviceCategoryName: 'Carolina TermiteShield', sca: 640.25, salesRepId: '16635' }),
    v({ appointmentId: 't2', appointmentDate: '2026-11-23', primaryTechnicianId: '15724', appointmentTypeName: 'Maintenance & Inspection', serviceCategoryName: 'Carolina TermiteShield', sca: 50, salesRepId: '16635' }),
    v({ appointmentId: 'w1', appointmentDate: '2026-11-20', primaryTechnicianId: '17907', tca: 175, appointmentTypeName: 'WDIR Inspection', serviceCategoryName: 'WDIR', sca: 270.88, salesRepId: '16635' }),
    v({ appointmentId: 'r1', appointmentDate: '2026-11-24', primaryTechnicianId: '19570', tca: 125, appointmentTypeName: 'Regular', serviceCategoryName: 'Commercial - General Pest Control', sca: 99, salesRepId: '16635' }),
    v({ appointmentId: 'i1', appointmentDate: '2026-11-24', primaryTechnicianId: '19570', appointmentTypeName: 'Initial', serviceCategoryName: 'Treatment', sca: 0 }),
    v({ appointmentId: 'q1', appointmentDate: '2026-11-24', primaryTechnicianId: '19570', appointmentTypeName: 'Initial', serviceCategoryName: 'Leads Marketing', sca: 20, salesRepId: '16635' }),
    v({ appointmentId: 'n1', appointmentDate: '2026-11-24', primaryTechnicianId: '19570', appointmentTypeName: 'Initial', serviceCategoryName: 'Gutter Guard', sca: 300, salesRepId: '16195' }),
  ];
  assert.equal(C.isSale(sales[0], config), true);
  assert.equal(C.isSale(sales[1], config), false);
  assert.equal(C.isSale(v({ appointmentTypeName: 'Treatment' }), config), false);
  const s = C.summarize(sales, config, period);
  const steve = s.office.find((r) => r.name === 'Steve B');
  assert.deepEqual(steve.initials.map((l) => l.appointmentId), ['w1', 't1']);
  assert.equal(steve.sales, 911.13);
  assert.equal(s.office.find((r) => r.name === 'Shelley').sales, 0);
  assert.ok(s.flags.some((f) => /"Gutter Guard" isn't in commissionTypes.*\$300\.00/.test(f)));
  assert.ok(!s.flags.some((f) => /Leads Marketing/.test(f)));
});

test('hours split: pooled production shared by clock hours (last week: $28,799 over 241.15 h)', () => {
  const summary = {
    period,
    teamProduction: 28799,
    techs: [
      ['15724', 'Sidney M.', 5509],
      ['15783', 'Aaron W.', 4609],
      ['17047', 'Steve H.', 4659],
      ['17829', 'Dustin M.', 4151],
      ['17907', 'Max R.', 5150],
      ['19570', 'Joey J.', 4721],
    ].map(([id, name, production]) => ({ id, name, production, byDay: {} })),
    office: [],
    flags: [],
  };
  const minutes = { 15724: 2534, 15783: 2499, 17047: 2570, 17829: 2021, 17907: 2375, 19570: 2470 };
  const s = C.split(summary, { minutes, days: {} }, config);
  const by = Object.fromEntries(s.rows.map((r) => [r.name, r.commission]));
  assert.deepEqual(by, { 'Sidney M.': 302.62, 'Aaron W.': 298.44, 'Steve H.': 306.92, 'Dustin M.': 241.36, 'Max R.': 283.63, 'Joey J.': 294.98 });
  assert.equal(s.teamHours, 241.15);
  assert.equal(s.perHour, 119.42);
  assert.ok(Math.abs(s.totalCommission - 0.06 * 28799) < 0.05);
});

test('sumHours: adds split shifts, skips entries with no total, ignores office staff, rejects unknown names', () => {
  const entries = [
    { date: '2026-11-18', name: 'Aaron K. White', in: '3:45pm', out: '4:32pm', total: '47m' },
    { date: '2026-11-18', name: 'Aaron K. White', in: '7:55am', out: '3:30pm', total: '7h 35m' },
    { date: '2026-11-19', name: 'Robert S. Hayden', in: '', out: '5:08pm', total: '–' },
    { date: '2026-11-19', name: 'Robert S. Hayden', in: '8:20am', out: '5:07pm', total: '8h 47m' },
    { date: '2026-11-19', name: 'Steve Barona', in: '10:05am', out: '5:08pm', total: '7h 03m' },
    { date: '2026-11-19', name: 'Maxim W. Rockwell', in: '8:02am', out: '3:03pm', total: '7h 10m' },
  ];
  const h = C.sumHours(entries, config, period);
  assert.equal(h.minutes['15783'], 502);
  assert.equal(h.minutes['17047'], 527);
  assert.equal(h.errors.length, 0);
  assert.ok(h.flags.some((f) => /Skipped Steve H\. Thu Nov 19/.test(f)));
  assert.ok(h.flags.some((f) => /Max R\. Thu Nov 19: 8:02am–3:03pm is 421 min/.test(f)));
  assert.ok(h.flags.some((f) => /No time clock entries at all for Fri Nov 13/.test(f)));
  const bad = C.sumHours([{ date: '2026-11-19', name: 'Someone New', total: '8h' }], config, period);
  assert.equal(bad.errors.length, 1);
});

test('DMs: tech DM has no own-production line; office DM lists every initial', () => {
  const t = C.techDm({ first: 'Sidney', hours: 42.23, commission: 302.62 }, { teamProduction: 28799, teamHours: 241.15, perHour: 119.42 }, config, period);
  assert.match(t, /Hi Sidney, here's your production commission for Fri Nov 13 – Thu Nov 19/);
  assert.match(t, /6% × \$119\.42 × 42\.23 = \*\$302\.62\*/);
  assert.doesNotMatch(t, /You completed/);
  assert.match(t, /– Daniel$/);
  const s = C.summarize(visits, config, period);
  const steve = s.office.find((r) => r.name === 'Steve B');
  const o = C.officeDm({ ...steve, first: 'Steve' }, config, period);
  assert.match(o, /2 completed initial visits/);
  assert.match(o, /Nov 13 — Pat Lee — Inspection \/ Consultation \(Inspection \/ Consultation\) — \$146\.76/);
  assert.match(o, /4% × \$294\.51 = \*\$11\.78\*/);
});

test('office commission: termite Treatment and WDIR Inspection visits count as initial types (Daniel, Nov 26)', () => {
  const p = C.payPeriod({ today: '2026-11-25' });
  const s = C.summarize(
    [
      v({ appointmentId: '40716', appointmentDate: '2026-11-24', primaryTechnicianId: '17829', tca: 210, appointmentTypeName: 'Treatment', serviceCategoryName: 'Carolina TermiteShield', sca: 433.4, salesRepId: '16195' }),
      v({ appointmentId: '40207', appointmentDate: '2026-11-20', primaryTechnicianId: '17907', tca: 175, appointmentTypeName: 'WDIR Inspection', serviceCategoryName: 'WDIR', sca: 270.88, salesRepId: '16635' }),
      v({ appointmentId: '1', appointmentDate: '2026-11-20', primaryTechnicianId: '17907', tca: 100, appointmentTypeName: 'Reservice', sca: 50, salesRepId: '16635' }),
    ],
    config,
    p,
  );
  const by = Object.fromEntries(s.office.map((r) => [r.name, r]));
  assert.equal(by['Shelley'].sales, 433.4);
  assert.deepEqual(by['Steve B'].initials.map((l) => l.appointmentId), ['40207']);
});

// ---- Dec 1, 2026: QuickBooks list, inspection findings, Google review pool
const Bn = require('../lib/bonuses');
const ifTechs = { a: { fullName: 'Aaron W', employeeId: '15783' }, b: { fullName: 'Sidney M', employeeId: '15724' } };
const p1126 = C.payPeriod({ today: '2026-11-26' });
const hoursSplit = () => {
  const summary = { period: p1126, teamProduction: 1000, techs: config.techs.map((t) => ({ id: t.id, name: t.name, production: 0, byDay: {} })), office: config.officeReps.map((r) => ({ id: r.id, name: r.name, sales: 100, commission: 4, initials: [] })), flags: [] };
  const minutes = Object.fromEntries(config.techs.map((t) => [t.id, 0]));
  minutes['15783'] = 3000;
  minutes['15724'] = 1000;
  return { summary, s: C.split(summary, { minutes, days: {} }, config) };
};

test('inspection findings: every bonus on the sheet for its week (a day behind payroll), "no" rows with a bonus too (Daniel, Dec 1)', () => {
  const rows = [
    { Tech: 'Aaron W', 'Visit date': '2026-11-19', Bonus: '$2', Counted: 'yes' }, // Thursday before the pay period: first day of the sheet week
    { Tech: 'Aaron W', 'Visit date': '2026-11-25', Bonus: '$5', Counted: 'yes' },
    { Tech: 'Aaron W', 'Visit date': '2026-11-26', Bonus: '$9', Counted: 'yes' }, // Thursday of the pay period: next sheet week
    { Tech: 'Sidney M', 'Visit date': '2026-11-20', Bonus: '$1.50', Counted: 'yes' },
    { Tech: 'Sidney M', 'Visit date': '2026-11-21', Bonus: '$2', Counted: 'no', Customer: 'Pat Lee', Finding: 'Yard burrows' },
    { Tech: 'Somebody', 'Visit date': '2026-11-21', Bonus: '$3', Counted: 'yes' },
  ];
  const r = Bn.inspectionBonuses(rows, ifTechs, config, p1126);
  assert.deepEqual(r.window, { from: '2026-11-19', thru: '2026-11-25' });
  assert.equal(r.byTech['15783'].total, 7);
  assert.equal(r.byTech['15724'].total, 3.5);
  assert.equal(r.total, 10.5);
  assert.ok(r.flags.some((f) => /paid 1 row\(s\) marked Counted = no.*Pat Lee \$2/.test(f)));
  assert.ok(r.flags.some((f) => /"Somebody" has \$3/.test(f)));
});

test('Google review pool: $10 × (this week − last week), never below $0; first week and changed profiles hold it', () => {
  const cfg = { ...config, googleReviews: { ...config.googleReviews, startsFrom: '' } };
  const counts = [{ name: 'Asheville', reviews: 210 }, { name: 'Hendersonville', reviews: 95 }];
  const hist = [
    { 'Week ending': '2026-11-19', Profile: 'Asheville', Reviews: '200' },
    { 'Week ending': '2026-11-19', Profile: 'Hendersonville', Reviews: '97' },
    { 'Week ending': '2026-11-12', Profile: 'Asheville', Reviews: '150' },
    { 'Week ending': '2026-11-12', Profile: 'Hendersonville', Reviews: '90' },
  ];
  const r = Bn.reviewPool(hist, counts, cfg, p1126);
  assert.deepEqual([r.total, r.lastTotal, r.newReviews, r.pool, r.held], [305, 297, 8, 80, false]);
  assert.ok(r.flags.some((f) => /fell on Hendersonville: 97 → 95/.test(f)));
  const down = Bn.reviewPool(hist, [{ name: 'Asheville', reviews: 190 }, { name: 'Hendersonville', reviews: 97 }], cfg, p1126);
  assert.deepEqual([down.newReviews, down.pool], [0, 0]);
  assert.ok(down.flags.some((f) => /went DOWN by 10/.test(f)));
  assert.equal(Bn.reviewPool([], counts, cfg, p1126).held, true);
  assert.equal(Bn.reviewPool(hist, [...counts, { name: 'Weaverville', reviews: 5 }], cfg, p1126).held, true);
  assert.equal(Bn.reviewPool(hist, counts, { ...cfg, googleReviews: { ...cfg.googleReviews, startsFrom: '2026-12-04' } }, p1126).pool, 0);
  // Only a new high pays: removed reviews don't come back (Daniel, Dec 1).
  const higher = hist.map((h) => (h['Week ending'] === '2026-11-12' && h.Profile === 'Asheville' ? { ...h, Reviews: '210' } : h)); // Nov 12 total 300
  const hw = Bn.reviewPool(higher, counts, cfg, p1126);
  assert.deepEqual([hw.highTotal, hw.highWeek, hw.newReviews, hw.pool], [300, '2026-11-12', 5, 50]);
  assert.equal(Bn.reviewPool(higher, [{ name: 'Asheville', reviews: 203 }, { name: 'Hendersonville', reviews: 97 }], cfg, p1126).pool, 0);
  // A rerun of the same week compares with the weeks before, not itself.
  assert.equal(Bn.reviewPool([...hist, { 'Week ending': '2026-11-26', Profile: 'Asheville', Reviews: '210' }], counts, cfg, p1126).lastWeek, '2026-11-19');
});

test('QuickBooks list: techs and office together, alphabetical by last name; review pool split by hours', () => {
  const { summary, s } = hoursSplit();
  const bonuses = { inspection: { byTech: { 15783: { total: 7 } }, window: { from: '2026-11-19', thru: '2026-11-25' } }, reviews: { total: 305, lastTotal: 297, lastWeek: '2026-11-19', highTotal: 297, highWeek: '2026-11-19', newReviews: 8, pool: 80, held: false }, flags: [] };
  const qb = C.quickbooksRows(summary, s, config, bonuses);
  assert.deepEqual(qb.map((r) => r.last), ['Barona', 'Hayden', 'Heaton', 'Jargo', 'Martinez', 'McCrystal', 'Rockwell', 'White']);
  const white = qb.find((r) => r.last === 'White');
  assert.deepEqual([white.commission, white.inspection, white.review, white.total], [45, 7, 60, 112]);
  assert.equal(qb.find((r) => r.last === 'Martinez').review, 20);
  const { markdown, dms } = C.report(summary, s, { flags: [] }, config, bonuses);
  assert.ok(markdown.indexOf('QuickBooks entry') < markdown.indexOf('Technician production commission'));
  assert.ok(/\| Aaron White \| Tech \| \$45\.00 \| \$7\.00 \| \$60\.00 \| \*\*\$112\.00\*\* \|/.test(markdown));
  const dm = dms.find((d) => d.to === 'Aaron W.');
  assert.equal(dm.amount, 112);
  assert.ok(/Inspection findings bonus: \*\$7\.00\*/.test(dm.text));
  assert.ok(/8 new reviews × \$10\.00 = \$80\.00, split by hours: \*\$60\.00\*/.test(dm.text));
  assert.ok(/Total this week: \*\$112\.00\*/.test(dm.text));
});

test('Google profiles: the Places search result is matched by street number + ZIP (two profiles share a name)', () => {
  const profiles = config.googleReviews.profiles;
  const results = [
    { id: 'A', displayName: { text: 'Catchy Pest Solutions' }, formattedAddress: '1796 Hendersonville Rd Suite H, Asheville, NC 28803, USA', userRatingCount: 919 },
    { id: 'W', displayName: { text: 'Catchy Pest Solutions' }, formattedAddress: '491 Allens Creek Rd Suite 2, Waynesville, NC 28786, USA', userRatingCount: 40 },
    { id: 'X', displayName: { text: 'Other Pest Co' }, formattedAddress: '491 Allens Creek Rd, Waynesville, NC 28786, USA' },
  ];
  assert.equal(profiles.length, 6);
  assert.equal(Bn.matchPlace(results, profiles.find((p) => p.name === 'Asheville')).id, 'A');
  assert.equal(Bn.matchPlace(results, profiles.find((p) => p.name === 'Waynesville')).id, 'W');
  assert.throws(() => Bn.matchPlace(results, profiles.find((p) => p.name === 'Morganton')), /no match/);
  assert.throws(() => Bn.matchPlace([...results, { ...results[0], id: 'A2' }], profiles.find((p) => p.name === 'Asheville')), /2 matches/);
});

test('review shout-outs: Google review emails -> reviews naming a tech (a "Steve" is Steve H.), added to that DM', () => {
  const email = (id, date, subject, items) => ({
    id,
    date,
    subject,
    html: `<div>Reviews can provide valuable feedback</div>${items.map(([who, text]) => `<div>${who}</div><div>${text}</div><a href="x">Reply to review</a>`).join('')}<div>See all reviews</div>`,
  });
  const emails = [
    email('1', '2026-11-30', 'h.m. left a review for Catchy Pest Solutions - Hendersonville', [['h.m. rowe', 'Joey was friendly, quick, and efficient. Thank you.']]),
    email('2', '2026-12-03', 'Catchy Pest Solutions, you got 6 new reviews', [
      ['Alexis de Seze', 'This user only left a rating'],
      ['Stephanie Nicole', 'We love Steve!!!! He always goes above and beyond!!!'],
      ['Sam Maxwell', 'Great service, Maximum effort.'], // "Max" only as a whole word
      ['Pat Lee', 'Dustin got here early morning and got our pest control done. He let me know to keep the dogs in for....'],
    ]),
    email('3', '2026-11-26', 'Catchy Pest Solutions, you got 1 new review', [['Old', 'Aaron was great']]), // before the period
  ];
  const period = C.payPeriod({ today: '2026-12-03' });
  assert.equal(Bn.reviewProfile('Jim left a review for Catchy Pest Solutions - Hendersonville'), 'Catchy Pest Solutions - Hendersonville');
  assert.equal(Bn.reviewProfile('Catchy Pest Solutions - Hendersonville, you got 9 new reviews'), 'Catchy Pest Solutions - Hendersonville');
  const sh = Bn.reviewShoutouts(emails, config, period);
  assert.deepEqual(sh.map((x) => [x.person, x.reviewer, x.truncated]), [['Joey J.', 'h.m. rowe', false], ['Steve H.', 'Stephanie Nicole', false], ['Dustin M.', 'Pat Lee', true]]);
  assert.equal(sh[0].profile, 'Catchy Pest Solutions - Hendersonville');

  const { summary, s } = hoursSplit();
  summary.period = period;
  const bonuses = { inspection: { byTech: {} }, reviews: {}, shoutouts: sh, flags: [] };
  const { markdown, dms } = C.report(summary, s, { flags: [] }, config, bonuses);
  assert.ok(/## Review shout-outs[\s\S]*\*\*Steve H\.\*\*: "We love Steve/.test(markdown));
  // Steve H. has no hours in this split, so no DM; check a tech who does via techDm directly.
  const dm = C.techDm({ first: 'Joey', hours: 30, commission: 100 }, s, config, period, null, sh.filter((x) => x.person === 'Joey J.'));
  assert.ok(/⭐ \*Customer shout-out this week:\*\n> "Joey was friendly, quick, and efficient\. Thank you\."\n> — h\.m\. rowe, Google review of Catchy Pest Solutions - Hendersonville \(Nov 30\)/.test(dm));
  assert.ok(dm.indexOf('shout-out') < dm.indexOf('Thanks for all the hard work'));
  assert.ok(!dms.some((d) => /shout-out/.test(d.text) && !/Joey|Steve|Dustin/.test(d.to)));
});

test('Remediation & Specialty Services: left out of tech production and office commission, totaled every week (Daniel, Dec 7)', () => {
  const rem = (o) => v({ serviceCategoryName: 'Remediation and Specialty Services ', appointmentDate: '2026-11-17', primaryTechnicianId: '19570', ...o });
  const list = [
    ...visits,
    rem({ appointmentId: '20', appointmentTypeName: 'Initial', price: 4200, tca: 3000, sca: 4100, salesRepId: '19570', salesRepName: 'Joey Jargo' }),
    rem({ appointmentId: '21', appointmentTypeName: 'Regular', price: 350, tca: 300 }),
    rem({ appointmentId: '22', appointmentTypeName: 'Initial', statusId: 'SVC_TICK_ACTIVE', price: 900 }),
    v({ appointmentId: '23', appointmentDate: '2026-11-17', primaryTechnicianId: '19570', serviceCategoryName: 'Specialty - Encapsulation', tca: 40 }),
  ];
  const s = C.summarize(list, config, period);
  const by = Object.fromEntries(s.techs.map((t) => [t.name, t.production]));
  assert.equal(by['Joey J.'], 40); // only the unlisted near-miss category counts
  assert.equal(s.teamProduction, 1542);
  assert.deepEqual([s.remediation.visits.length, s.remediation.price, s.remediation.tca, s.remediation.sca], [2, 4550, 3300, 4100]);
  assert.equal(s.remediation.visits[0].tech, 'Joey J.');
  assert.equal(s.remediation.visits[0].salesRep, 'Joey Jargo');
  assert.equal(s.remediation.open.length, 1);
  assert.ok(!s.flags.some((f) => /Still open.*Joey/.test(f)));
  assert.ok(!s.flags.some((f) => /Remediation and Specialty.*commissionTypes/.test(f)));
  assert.ok(s.flags.some((f) => /"Specialty - Encapsulation".*isn't in excludedCategories/.test(f)));
  const md = C.remediationLines(s.remediation).join('\n');
  assert.match(md, /Total price: \*\*\$4,550\.00\*\* over 2 completed visits/);
  assert.match(md, /Still open \(not in the total\).*appt 22/);
  assert.match(C.remediationLines({ ...s.remediation, visits: [], open: [] }).join('\n'), /No completed visits this week/);
});

test('inspection findings: a tech who missed the weekly minimum is paid $0, with a flag', () => {
  const B = require('../lib/bonuses');
  const fs = require('node:fs');
  const path = require('node:path');
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  const ifConfig = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'inspection-findings', 'config.json'), 'utf8'));
  const tech = config.techs.find((t) => Object.values(ifConfig.technicians).some((x) => x.employeeId === t.id));
  const sheetTech = Object.values(ifConfig.technicians).find((x) => x.employeeId === tech.id);
  const period = { from: '2026-12-11', thru: '2026-12-17' };
  const rows = [{ Tech: sheetTech.fullName, 'Visit date': '2026-12-11', Bonus: '10', Counted: 'yes', Finding: 'Termites' }];
  const paid = B.inspectionBonuses(rows, ifConfig.technicians, config, period, { [tech.id]: { counted: 1, days: 5, required: 15, met: true } });
  assert.equal(paid.byTech[tech.id].total, 10);
  const missed = B.inspectionBonuses(rows, ifConfig.technicians, config, period, { [tech.id]: { counted: 1, days: 5, required: 15, met: false } });
  assert.equal(missed.byTech[tech.id].total, 0);
  assert.equal(missed.total, 0);
  assert.match(missed.flags.join(' '), /missed the weekly minimum \(1 counted findings, 15 needed for 5 days worked\): paid \$0 instead of \$10/);
});
