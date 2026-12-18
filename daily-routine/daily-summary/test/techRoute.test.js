const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../../inspection-findings/lib/common');
const R = require('../tech-route');

const config = loadConfig();
const today = '2026-12-07';
const appt = (over) => ({ appointmentId: '1', customerId: '10', customerFirstName: 'Pat', customerLastName: 'Sample', serviceId: '100', serviceCategoryId: 'GPCONETIME', serviceCategoryName: 'HomeShield - Signature Pest Control', statusId: 'SVC_TICK_ACTIVE', appointmentTypeName: 'Regular', primaryTechnicianId: '17047', serviceAddress: { address: '1 Test Ln', city: 'Asheville', stateOrProvince: 'NC', postalCode: '28803' }, ...over });
const keys = (f) => f.list.map((x) => x.key);

test('trap counts: day X of Y, last day, setup day, unclosed past visits, cancelled never count', () => {
  const h = [
    { appointmentId: '1', appointmentDate: '2026-12-01', statusId: 'SVC_TICK_COMPLETED' },
    { appointmentId: '2', appointmentDate: '2026-12-02', statusId: 'SVC_TICK_ACTIVE', primaryTechnicianId: '15783' },
    { appointmentId: '3', appointmentDate: '2026-12-04', statusId: 'SVC_TICK_SUBMITTED' },
    { appointmentId: '4', appointmentDate: '2026-12-05', statusId: 'SVC_TICK_CANCELLED' },
    { appointmentId: '5', appointmentDate: today, statusId: 'SVC_TICK_ACTIVE' },
    { appointmentId: '6', appointmentDate: '2026-12-09', statusId: 'SVC_TICK_ACTIVE', primaryTechnicianId: '17047' },
  ];
  const c = R.trapCounts(h, today, ['5']);
  assert.deepEqual([c.verified, c.day, c.of, c.lastDay, c.setupDay, c.nextVisit], [true, 3, 4, false, false, '2026-12-09']);
  assert.deepEqual(c.unclosed.map((u) => u.date), ['2026-12-02']);
  const last = R.trapCounts(h.slice(0, 5), today, ['5']);
  assert.deepEqual([last.day, last.of, last.lastDay], [3, 3, true]);
  assert.equal(R.trapCounts(h, today, ['99']).verified, false);
});

test('findings: a plan (active or pending) or today\'s visit hides its findings; Catchy Club hides all three plans, not encapsulation', () => {
  const sig = R.findingsFor({ services: [], stopAppointments: [appt()], sheetRows: [], customerId: '10', today, config });
  assert.deepEqual(keys(sig), ['rodent_droppings', 'yard_burrows', 'termites', 'wood_to_ground', 'moisture_over_20', 'fungi_mold']);
  const pending = R.findingsFor({ services: [{ statusId: 'CSC_PENDING', serviceCategoryId: 'TERMSRV' }, { statusId: 'CSC_CANCELLED', serviceCategoryId: 'RODENT' }], stopAppointments: [appt()], sheetRows: [], customerId: '10', today, config });
  assert.deepEqual(keys(pending), ['rodent_droppings', 'yard_burrows', 'moisture_over_20', 'fungi_mold']);
  const trap = R.findingsFor({ services: [], stopAppointments: [appt({ serviceCategoryId: '11004' })], sheetRows: [], customerId: '10', today, config });
  assert.ok(!keys(trap).includes('rodent_droppings') && keys(trap).includes('stinging_nest'));
  const club = R.findingsFor({ services: [{ statusId: 'CSC_ACTIVE', serviceCategoryId: '11001' }], stopAppointments: [appt({ serviceCategoryId: '11001' })], sheetRows: [], customerId: '10', today, config });
  assert.deepEqual(keys(club), ['moisture_over_20', 'fungi_mold']);
});

test('findings: an open inspection findings quote (90 days) and a recent encapsulation visit (180 days) hide those findings', () => {
  const rows = [
    { 'Customer ID': '10', Status: 'quoted', 'Visit date': '2026-11-20', 'Credit good through': '2027-02-18', 'Post ID': '1.1:termite' },
    { 'Customer ID': '10', Status: 'quoted', 'Visit date': '2026-08-01', 'Credit good through': '2026-10-30', 'Post ID': '1.2:critter' },
    { 'Customer ID': '10', Status: 'task for office', 'Visit date': '2026-07-01', 'Post ID': '1.3:encapsulation' },
    { 'Customer ID': '11', Status: 'quoted', 'Visit date': '2026-11-20', 'Credit good through': '2027-02-18', 'Post ID': '1.4:signature' },
  ];
  const f = R.findingsFor({ services: [], stopAppointments: [appt({ serviceCategoryId: '12505' })], sheetRows: rows, customerId: '10', today, config });
  assert.deepEqual(keys(f), ['stinging_nest', 'carpenter_bees', 'rodent_droppings', 'yard_burrows']);
  const old = rows.map((r) => (r['Post ID'] === '1.3:encapsulation' ? { ...r, 'Visit date': '2026-06-01' } : r));
  assert.ok(keys(R.findingsFor({ services: [], stopAppointments: [appt({ serviceCategoryId: '12505' })], sheetRows: old, customerId: '10', today, config })).includes('fungi_mold'));
});

test('findings: version 2.0 bonuses, the same on inspection and one-time visits (no 1.5x since Dec 8)', () => {
  const f = R.findingsFor({ services: [], stopAppointments: [appt({ serviceCategoryId: '12505' })], sheetRows: [], customerId: '10', today, config });
  assert.deepEqual(f.list.map((x) => x.bonus), [2, 3, 4, 4, 10, 2, 4, 3]);
  const insp = R.findingsFor({ services: [], stopAppointments: [appt({ serviceCategoryId: '12501' })], sheetRows: [], customerId: '10', today, config });
  assert.deepEqual(insp.list.map((x) => x.bonus), [2, 3, 4, 4, 10, 2, 4, 3]);
});

test('stops: one per customer and address, in scheduled order; the DM shows trap days and LAST DAY', () => {
  const a = [
    appt({ appointmentId: '3', customerId: '30', customerFirstName: 'Late', scheduledTime: '15:00:00' }),
    appt({ appointmentId: '1', customerId: '20', customerFirstName: 'Ron', serviceCategoryId: 'RODENT', appointmentTypeName: 'Initial', scheduledTime: '12:00:00' }),
    appt({ appointmentId: '2', customerId: '20', customerFirstName: 'Ron', serviceId: '200', serviceCategoryId: '11004', scheduledTime: '11:40:00', arrivalFrom: '11:00:00', arrivalThru: '13:00:00' }),
    appt({ appointmentId: '4', customerId: '40', customerFirstName: 'null', customerLastName: 'Smoky Elk Rentals', scheduledTime: '09:00:00' }),
  ];
  const stops = R.stopsOf(a);
  assert.deepEqual(stops.map((s) => s.first.customerId), ['40', '20', '30']);
  const ctx = { today, trapJobs: [{ customerId: '20', serviceId: '200', verified: true, day: 6, of: 6, lastDay: true }], findingsByStop: new Map(stops.map((s) => [s, { list: [], multiplier: 1 }])) };
  const [text] = R.techTexts(R.TECHS[1], stops, ctx);
  assert.match(text, /Good morning, Steve! Your route for Monday, Dec 7: 3 stops, 4 appointments/);
  assert.match(text, /\*\*1\. Smoky Elk Rentals\*\*/);
  assert.match(text, /\*\*2\. Ron Sample\*\*\n📍 \[1 Test Ln, Asheville\]\(https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=1%20Test%20Ln%2C%20Asheville%2C%20NC%2028803\)\nWildlife\/Rodent \+ HomeShield Critter · 🆕 Initial · ⏰ 11:00 AM – 1:00 PM\n🪤 Day 6 of 6 — ⚠️ LAST DAY/);
  assert.match(text, /🔍 No inspection findings at this stop/);
  assert.match(text, /🔄 Please refresh Briostack/);
  assert.deepEqual(R.techTexts(R.TECHS[3], [], ctx), ['👷 Good morning, Max! No appointments on your schedule today (Monday, Dec 7).']);
});

test('a long route splits into messages under Slack\'s limit, at stop boundaries', () => {
  const a = Array.from({ length: 30 }, (_, i) => appt({ appointmentId: String(i + 1), customerId: String(100 + i), scheduledTime: `${String(8 + Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}:00` }));
  const stops = R.stopsOf(a);
  const all = { list: config.findings.filter((f) => f.techList).map((f) => ({ short: f.short, bonus: f.bonus })), multiplier: 1 };
  const texts = R.techTexts(R.TECHS[0], stops, { today, trapJobs: [], findingsByStop: new Map(stops.map((s) => [s, all])) });
  assert.ok(texts.length > 1);
  for (const t of texts) assert.ok(t.length <= 3500, t.length);
  assert.match(texts[1], /^\(Aaron's route, continued\)/);
  assert.equal(texts.join('\n').match(/^\*\*\d+\. /gm).length, 30);
});

test('remediation: the rep\'s quote app link, a deep link at Inspection and Quote stops, the work order on crew days', () => {
  const RQ = require('../../remediation-quote/lib/record');
  const P = require('../../remediation-quote/lib/pricing');
  const rqConfig = require('../../remediation-quote/config.json');
  assert.equal(R.quoteLinkFor({ steve: 'abc123' }, '17047'), `${rqConfig.pageUrl}?k=abc123`);
  assert.equal(R.quoteLinkFor({ joey: 'x' }, '17047'), null);
  assert.equal(R.quoteLinkFor(null, '17047'), null);

  const crawl = { on: true, sections: [{ length: 30, width: 50 }], heightIn: 36, vents: 8, piers: 8, accessDoor: 'good' };
  const q = P.quote({ encapsulation: crawl }, rqConfig.pricing, { scopes: ['encapsulation'] });
  const record = RQ.buildRecord({
    submission: { rep: 'steve', draftId: 'abcd1234', inputs: { encapsulation: crawl }, checklist: [{ key: 'moisture', status: 'problem', reading: '25', photos: ['p1'] }], shown: { version: rqConfig.pricing.version, essential: q.options.essential.total, complete: q.options.complete.total } },
    config: { ...rqConfig, testPhone: null, testEmail: null }, customer: { customerId: '50', name: 'Jo Crawl', first: 'Jo', address: '5 Damp Rd, Asheville', plans: [] }, now: Date.parse('2026-12-15T15:00:00Z'),
  });
  record.status = 'sold';
  record.sold = { option: 'essential', plan: 'completion', date: '2026-12-15', by: 'Steve H' };
  record.briostack = { serviceId: '900' };
  assert.equal(R.soldRecordFor([{ status: 'sent' }, record], '900'), record);
  assert.equal(R.soldRecordFor([{ status: 'sent' }], '900'), null);

  const a = [
    appt({ appointmentId: '1', customerId: '40', customerFirstName: 'Quinn', appointmentTypeId: '13028', scheduledTime: '09:00:00' }),
    appt({ appointmentId: '2', customerId: '50', customerFirstName: 'Jo', customerLastName: 'Crawl', serviceId: '900', serviceCategoryId: '12509', appointmentTypeId: '13026', appointmentTypeName: 'Initial', scheduledTime: '11:00:00' }),
  ];
  const stops = R.stopsOf(a);
  const link = `${rqConfig.pageUrl}?k=abc123`;
  const ctx = {
    today, trapJobs: [], findingsByStop: new Map(stops.map((s) => [s, { list: [] }])),
    quoteLinks: new Map([['17047', link]]),
    workOrders: new Map([[stops[1], { quoteId: record.quoteId, texts: R.workOrderTexts(record, 'Jo Crawl') }]]),
  };
  const texts = R.techTexts(R.TECHS[1], stops, ctx);
  assert.doesNotMatch(texts[0], /Your quote app/);
  assert.match(texts[0], /📝 \[Quote this home in the app\]\(.*abc123&c=40\)/);
  assert.match(texts[0], /Remediation · 🆕 Initial/);
  assert.match(texts[0], /🧰 Remediation job: the full crew work order is below/);
  assert.match(texts.at(-1), /^🧰 Crew work order: Jo Crawl/);
  assert.match(texts.at(-1), /WORK ORDER: ESSENTIAL PROTECTION/);
  for (const t of texts) assert.ok(t.length <= 3500);
  // No link for a tech who isn't a rep; a work order that couldn't load says where it is.
  ctx.workOrders.set(stops[1], { error: 'no sold quote in Drive' });
  const max = R.techTexts(R.TECHS[3], stops, ctx);
  assert.doesNotMatch(max.join('\n'), /quote app/i);
  assert.match(max[0], /work order on the Documents tab/);
});

test('quote follow-ups: sent quotes due today, with phone, prices and link', () => {
  const rec = (over) => ({ status: 'sent', sentDate: '2026-12-15', calls: ['2026-12-15', '2026-12-18'], customer: { customerId: '19696', name: 'Sam Sample', phones: ['+18285550100'] }, options: { complete: { total: 12096 }, essential: { total: 9556 } }, ...over });
  const due = R.followUpsDue([rec(), rec({ status: 'sold', sold: {} }), rec({ calls: ['2026-12-16', '2026-12-21'] })], '2026-12-18');
  assert.equal(due.length, 1);
  const text = R.followUpText(due, 'https://catchypestsolutions.com/rep-quote/?k=abc');
  assert.match(text, /Quotes to follow up on today \(1\)/);
  assert.match(text, /\*Sam Sample\* \(#19696\) \(828\) 555-0100: Complete \$12096 · Essential \$9556, sent Tue, Dec 15/);
  assert.match(text, /\[Open it\]\(https:\/\/catchypestsolutions.com\/rep-quote\/\?k=abc&c=19696\)/);
  assert.match(text, /office confirms the day and takes payment/);
  assert.equal(R.followUpsDue([rec()], '2026-12-15').length, 0);
});
