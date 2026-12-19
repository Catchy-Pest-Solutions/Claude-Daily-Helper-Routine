const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const cal = require('../../src/callReview/calendar');
const rules = require('../lib/rules');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const content = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'content.json'), 'utf8'));
const live = { ...config, testMode: false };
const testing = { ...config, testMode: true };
const TODAY = '2026-12-07';

function svc(over = {}) {
  return {
    serviceId: 501,
    serviceCategoryName: 'HomeShield - Signature Pest Control',
    statusId: 'CSC_ACTIVE',
    createdDate: '2026-10-12T10:00:00',
    initialAmount: 397,
    initialDiscount: 50,
    invoiceScheduledAmount: 59,
    serviceContract: { contractType: 'CONTRACT_TIME', contractTime: 12, contractTimeUnits: 'MONTHS', contractExpires: '2027-10-13' },
    serviceAddress: { address: '42 Maple Ridge Dr', city: 'Asheville' },
    ...over,
  };
}

// ---------- $50 early-cancel fee ----------

test('fee: 12-month discount taken, in term, signed after June 1 -> $50', () => {
  const s = svc();
  assert.deepStrictEqual(rules.earlyCancelFee(s, [s], config, TODAY).fee, 50);
});

test('fee: paid a 12-month price with no separate discount -> $50', () => {
  const s = svc({ serviceCategoryName: 'HomeShield - Critter Control', initialAmount: 647, initialDiscount: 0 });
  const r = rules.earlyCancelFee(s, [s], config, TODAY);
  assert.strictEqual(r.fee, 50);
  assert.match(r.reason, /12-month price/);
});

test('fee: always the flat $50, never more', () => {
  const s = svc({ initialDiscount: 150 });
  assert.strictEqual(rules.earlyCancelFee(s, [s], config, TODAY).fee, 50);
});

test('fee: no-contract price -> no fee', () => {
  const s = svc({ initialAmount: 397, initialDiscount: 0 });
  const r = rules.earlyCancelFee(s, [s], config, TODAY);
  assert.strictEqual(r.fee, 0);
  assert.match(r.reason, /not a 12-month price/);
});

test('fee: another active plan -> no fee; trapping companion does not count', () => {
  const s = svc();
  const other = svc({ serviceId: 502, serviceCategoryName: 'Carolina TermiteShield' });
  assert.strictEqual(rules.earlyCancelFee(s, [s, other], config, TODAY).reason, 'has another active plan');
  const trapping = svc({ serviceId: 503, serviceCategoryName: 'Wildlife / Rodent Trapping Service' });
  assert.strictEqual(rules.earlyCancelFee(s, [s, trapping], config, TODAY).fee, 50);
  const quote = svc({ serviceId: 504, serviceCategoryName: 'Quote - Critter Control' });
  assert.strictEqual(rules.earlyCancelFee(s, [s, quote], config, TODAY).fee, 50);
});

test('fee: anything unclear -> no fee', () => {
  const cases = [
    svc({ serviceContract: { contractType: 'CONTRACT_TIME', contractTime: 12, contractTimeUnits: 'MONTHS', contractExpires: '2026-11-01' } }),
    svc({ serviceContract: { contractType: 'CONTRACT_TIME', contractTime: 12, contractTimeUnits: 'MONTHS' } }),
    svc({ serviceContract: null }),
    svc({ serviceContract: { contractType: 'NONE' } }),
    svc({ createdDate: '2026-05-20T09:00:00' }),
    svc({ createdDate: null }),
    svc({ initialAmount: null, initialDiscount: 0 }),
  ];
  for (const s of cases) assert.strictEqual(rules.earlyCancelFee(s, [s], config, TODAY).fee, 0, JSON.stringify(s.serviceContract) + s.createdDate);
});

// ---------- which tasks ----------

test('isCancelTask: group OR Claude AI, and only open tasks', () => {
  const base = { taskId: 9, statusId: rules.OPEN };
  assert.ok(rules.isCancelTask({ ...base, groupId: 19996 }, config).ok);
  assert.ok(rules.isCancelTask({ ...base, employeeId: '19995' }, config).ok);
  assert.ok(!rules.isCancelTask({ ...base, groupId: 1, employeeId: 16635 }, config).ok);
  assert.ok(!rules.isCancelTask({ ...base, statusId: rules.DONE, groupId: 19996 }, config).ok);
  assert.ok(!rules.isCancelTask(null, config).ok);
});

test('the results task never re-triggers the cancel flow', () => {
  assert.notStrictEqual(config.resultsEmployeeId, config.claudeEmployeeId);
  assert.notStrictEqual(config.testResultsEmployeeId, config.claudeEmployeeId);
});

// ---------- the text ----------

test('linkText: first name, link, 24 hours, signed by the office person', () => {
  const t = rules.linkText({ firstName: 'Sarah', url: 'https://catchypestsolutions.com/cancel/?t=abc', signerFirst: 'Shelley', hours: 24 });
  assert.match(t, /^Hi Sarah, here's your link/);
  assert.match(t, /cancel\/\?t=abc/);
  assert.match(t, /expires in 24 hours/);
  assert.match(t, /-Shelley, Catchy Pest Solutions$/);
  assert.match(rules.linkText({ firstName: null, url: 'u', signerFirst: null, hours: 24 }), /^Hi, here's.*-Catchy Pest Solutions$/s);
});

test('firstNameOf: tidy first names only', () => {
  assert.strictEqual(rules.firstNameOf({ firstName: 'SARAH jane' }), 'Sarah');
  assert.strictEqual(rules.firstNameOf({ firstName: 'ABC Properties LLC' }), 'Abc');
  assert.strictEqual(rules.firstNameOf({ firstName: '' }), null);
  assert.strictEqual(rules.firstNameOf({ firstName: '123' }), null);
});

// ---------- the snapshot ----------

function snapshot(services, over = {}) {
  return rules.buildSnapshot({
    token: 'tok_abcdefghijkl',
    task: { taskId: 77 },
    customer: { customerId: 19629, firstName: 'Sarah', dateAcquired: '2024-03-02' },
    services,
    appointments: [{ statusId: 'SVC_TICK_COMPLETED' }, { statusId: 'SVC_TICK_COMPLETED' }, { statusId: 'SVC_TICK_ACTIVE' }],
    signer: 'Shelley',
    nowMs: cal.easternToMs(TODAY, '14:00'),
    config: live,
    content,
    ...over,
  });
}

test('buildSnapshot: page data has plans, prices and fee; office reasons stay off the page', () => {
  const s1 = svc();
  const s2 = svc({ serviceId: 502, serviceCategoryName: 'HomeShield - Critter Control', invoiceScheduledAmount: 49, statusId: 'CSC_ACTIVE' });
  const quote = svc({ serviceId: 503, serviceCategoryName: 'Quote - Signature Pest' });
  const snap = snapshot([s1, s2, quote]);
  assert.strictEqual(snap.expiresAt, new Date(cal.easternToMs(TODAY, '14:00') + 24 * 3600e3).toISOString());
  assert.deepStrictEqual(snap.page.plans.map((p) => p.key), ['signature', 'critter']);
  assert.strictEqual(snap.page.since, 'March 2024');
  assert.strictEqual(snap.page.visits, 2);
  const sig = snap.page.plans[0];
  assert.strictEqual(sig.monthly, 59);
  assert.strictEqual(sig.prepay, 599);
  assert.strictEqual(sig.fee, 0); // two plans: no fee
  assert.strictEqual(sig.address, '42 Maple Ridge Dr, Asheville');
  assert.strictEqual(snap.page.plans[1].finalVisit, 'required');
  assert.ok(!JSON.stringify(snap.page).includes('another active plan'));
  assert.strictEqual(snap.office[0].feeReason, 'has another active plan');
  assert.ok(snap.page.holidays.includes('2026-12-25'));
});

test('buildSnapshot: single plan with the fee shows "through" month', () => {
  const snap = snapshot([svc()]);
  assert.strictEqual(snap.page.plans[0].fee, 50);
  assert.strictEqual(snap.page.plans[0].feeThrough, 'Oct 2027');
});

test('page copy follows the wording rules', () => {
  const all = JSON.stringify(content.plans).toLowerCase();
  for (const word of ['safe', 'non-toxic', 'harmless', 'chemical-free', 'all-natural', 'every 4 weeks', 'steve']) assert.ok(!all.includes(word), word);
});

// ---------- the finished form ----------

test('normalizeSubmission: strips markup, caps lengths, rejects unknown keys', () => {
  const s = rules.normalizeSubmission({
    token: 'tok', serviceId: '501', reason: 'hack', offers: ['freeze', 'bogus', 'better', 'eco'], accepted: 'free-money',
    feedback: '<script>x</script>' + 'a'.repeat(3000),
    details: { freezeMonths: 9, visitDate: 'tomorrow', seeing: ['Ants', '<b>'], access: 'Gate 12' },
  });
  assert.strictEqual(s.reason, 'other');
  assert.deepStrictEqual(s.offers, ['freeze', 'better']);
  assert.strictEqual(s.accepted, null);
  assert.ok(!s.feedback.includes('<'));
  assert.ok(s.feedback.length <= 2000);
  assert.strictEqual(s.details.freezeMonths, null);
  assert.strictEqual(s.details.visitDate, null);
  assert.strictEqual(s.details.access, 'Gate 12');
});

test('parsePayload: relay JSON, wrapped or bare', () => {
  const p = rules.parsePayload('Fired: {"event":"cancel_form_submitted","token":"abcdefghijklmnop","answers":{"serviceId":"501","reason":"price"}}');
  assert.strictEqual(p.token, 'abcdefghijklmnop');
  assert.strictEqual(p.answers.serviceId, '501');
  assert.strictEqual(rules.parsePayload('no json here'), null);
  assert.strictEqual(rules.parsePayload('{"event":"x"}'), null);
});

const customer = { customerId: 19629, firstName: 'Sarah', lastName: 'Lee' };
const nowMs = cal.easternToMs(TODAY, '14:00'); // Monday

test('formResults: cancel -> task for Steve with the protocol steps, due next business day', () => {
  const snap = snapshot([svc()]);
  const r = rules.formResults({
    raw: { token: snap.token, serviceId: '501', reason: 'notnow', probe: 'price', feedback: 'Too pricey', offers: ['prepay', 'better'], accepted: null, details: { finalDate: '2026-12-10', access: 'Gate 1234' } },
    snapshot: snap, customer, nowMs, config: live,
  });
  assert.strictEqual(r.outcome, 'CANCEL');
  assert.strictEqual(r.saved, false);
  assert.strictEqual(r.task.employeeId, '16635');
  assert.strictEqual(r.task.taskTypeId, 'COMMUNICATION_FOLLOWUP');
  assert.strictEqual(r.task.partyId, '19629');
  assert.match(r.task.dueDate, /^2026-12-08T17:00/);
  assert.match(r.task.description, /Sarah Lee \(#19629\)/);
  assert.match(r.task.description, /asked again: Too expensive/);
  assert.match(r.task.description, /Annual prepay - declined; Better price.* - declined/);
  assert.match(r.task.description, /"Too pricey"/);
  assert.match(r.task.description, /Tech note: "FINAL VISIT - perform complimentary final service if customer would like\."/);
  assert.ok(!/RODENT|TERMITE STATIONS/.test(r.task.description));
  assert.match(r.task.description, /Thursday, Dec 10, 2026/);
  assert.match(r.task.description, /Gate 1234/);
  assert.match(r.task.description, /\$50 early-cancel fee/);
  assert.match(r.task.description, /couldn't read the invoices/);
  assert.match(r.task.description, /4\. Delete the recurring invoice schedule\./);
  assert.ok(!/pop-up/i.test(r.task.description));
  assert.strictEqual(r.communication.subject, '[AI TASK] Cancel form completed (task 77, service 501)');
  assert.match(r.slack, /\*CANCEL\*/);
  assert.ok(!/text the customer/i.test(r.task.description));
  assert.strictEqual(r.confirmation, "Thanks Sarah, your HomeShield Signature Pest Control cancellation is in. Final treatment: Thursday, Dec 10. Thanks for the honest feedback. We'd be glad to have you back anytime. -Shelley, Catchy Pest Solutions");
});

// ---------- the final bill ----------

const appt = (id, date, statusId, type = 'Regular', serviceId = 501) => ({ appointmentId: id, appointmentDate: date, statusId, appointmentTypeName: type, serviceId });
const inv = (id, date, amount, title = 'Regular Charge', paid = amount, serviceId = 501) => ({ invoiceId: id, invoiceDate: `${date}T06:05:00-07:00`, title: `HomeShield - Signature Pest Control - ${title}`, totalAmount: amount, paidAmount: paid, serviceId });
const cancelRaw = (snap, details) => ({ token: snap.token, serviceId: '501', reason: 'notnow', probe: 'pesticide', feedback: '', offers: ['eco', 'freeze'], accepted: null, details });
// Jeff Fleagle, the first real one (Dec 8, 2026): charged Nov 6 and Dec 4
// since the Oct 21 visit, declined the final treatment, open visit Dec 8.
const jeffAppts = [appt(1, '2026-06-12', 'SVC_TICK_COMPLETED', 'Initial'), appt(2, '2026-07-01', 'SVC_TICK_COMPLETED'), appt(3, '2026-10-21', 'SVC_TICK_COMPLETED'), appt(39141, '2026-12-08', 'SVC_TICK_ACTIVE'), appt(9, '2026-11-01', 'SVC_TICK_COMPLETED', 'Regular', 999)];
const jeffInv = [inv(1, '2026-06-12', 347, 'Initial Service Charge'), inv(2, '2026-10-09', 59), inv(3, '2026-10-21', 0, 'Regular Service Charge'), inv(4, '2026-11-06', 59), inv(5, '2026-12-04', 59)];

test('final bill: monthly already charged since the last visit -> just the $50 fee; declined visit -> invoice, cancel open visit', () => {
  const snap = snapshot([svc()]);
  const r = rules.formResults({ raw: cancelRaw(snap, { finalSkipped: true }), snapshot: snap, customer, nowMs, config: live, appointments: jeffAppts, invoices: jeffInv });
  assert.deepStrictEqual([r.bill.notice, r.bill.fee, r.bill.total], [0, 50, 50]);
  assert.match(r.task.description, /1\. Final visit: DECLINED by the customer\. No appointment, nobody goes out\. Cancel the open appointment: Tue Dec 8 Regular \(#39141\)\./);
  assert.match(r.task.description, /2\. FINAL BILL: \$50\. Create one invoice for \$50\./);
  assert.match(r.task.description, /No 30-day notice charge: .*last visit on Oct 21: Nov 6 \$59, Dec 4 \$59/);
  assert.match(r.task.description, /Contract Complete now/);
  assert.match(r.task.description, /4\. Delete the recurring invoice schedule\.\n/);
  assert.ok(!/charged .* again/.test(r.task.description));
  assert.match(r.task.description, /Refunds need Daniel's approval/);
  assert.ok(!/FINAL VISIT -/.test(r.task.description));
  assert.match(r.slack, /Final bill: \$50, final visit declined/);
});

test('final bill: no monthly charge since the last visit -> one month + $50; final visit booked', () => {
  const snap = snapshot([svc()]);
  const appts = [appt(1, '2026-11-20', 'SVC_TICK_COMPLETED'), appt(2, '2027-01-29', 'SVC_TICK_ACTIVE')];
  const r = rules.formResults({ raw: cancelRaw(snap, { finalDate: '2026-12-10' }), snapshot: snap, customer, nowMs, config: live, appointments: appts, invoices: [inv(1, '2026-11-06', 59)] });
  assert.deepStrictEqual([r.bill.notice, r.bill.total], [59, 109]);
  assert.match(r.task.description, /FINAL BILL: \$109\. Bill \$109 with the final visit\./);
  assert.match(r.task.description, /\$59 30-day notice \(one month\): no monthly charge has processed since the last visit on Nov 20/);
  assert.match(r.task.description, /Thursday, Dec 10, 2026.*Create the appointment.*FINAL VISIT - .*Cancel the other open appointments: Fri Jan 29/);
  assert.match(r.task.description, /Contract Complete after the final visit/);
});

test('final bill: no fee, unpaid invoice flagged; no fee and nothing due -> nothing to bill', () => {
  const snap = snapshot([svc({ initialDiscount: 0, initialAmount: 397 })]);
  let r = rules.formResults({ raw: cancelRaw(snap, { finalSkipped: true }), snapshot: snap, customer, nowMs, config: live, appointments: [appt(1, '2026-10-21', 'SVC_TICK_COMPLETED')], invoices: [inv(4, '2026-11-06', 59), inv(5, '2026-12-04', 59, 'Regular Charge', 0)] });
  assert.strictEqual(r.bill.total, 0);
  assert.match(r.task.description, /FINAL BILL: \$0\. Nothing to bill\./);
  assert.match(r.task.description, /Dec 4 \$59 UNPAID/);
  assert.match(r.task.description, /invoice #5 \(Dec 4\) \$59 unpaid/);
  assert.match(r.task.description, /No early-cancel fee/);
  assert.match(r.task.description, /No open appointments/);
});

test('saves: the visit the customer picked, their tech note, and the open visit to move', () => {
  const snap = snapshot([svc()]);
  const raw = { token: snap.token, serviceId: '501', reason: 'pesticide', feedback: '', offers: ['eco'], accepted: 'eco', details: { visitDate: '2026-12-10', techNotes: 'Dog in the yard <b>after 3</b>' } };
  const r = rules.formResults({ raw, snapshot: snap, customer, nowMs, config: live, appointments: [appt(39141, '2026-12-15', 'SVC_TICK_ACTIVE')], invoices: [] });
  assert.match(r.task.description, /SCHEDULE THE NEXT VISIT on Thursday, Dec 10, 2026 \(the customer picked this day\)\. Already on the schedule: Tue Dec 15 Regular \(#39141\)\. Move it to that day/);
  assert.match(r.task.description, /Tech note from the customer: "Dog in the yard bafter 3\/b"/);
  assert.match(r.slack, /Visit to book: Thu Dec 10 \(note: "Dog/);
  assert.match(r.confirmation, /starting with your next visit on Thursday, Dec 10\. Same price\./);
  for (const k of ['prepay', 'fix']) {
    const t = rules.formResults({ raw: { ...raw, accepted: k, offers: [k] }, snapshot: snap, customer, nowMs, config: live }).task.description;
    assert.match(t, /on Thursday, Dec 10, 2026 \(the customer picked this day\)/, k);
    assert.match(t, /Tech note from the customer/, k);
  }
  const page = fs.readFileSync(path.join(__dirname, '..', 'wordpress', 'cancel-page.html'), 'utf8');
  assert.match(page, /if your monthly charge hasn\\'t processed since your last visit, one more month/);
  assert.ok(!/any charge due in the next 30 days/.test(page));
});

// ---------- the loyalty rate ----------

test('loyalty rate: % off rounded down, per plan; prepaid / no price = no offer', () => {
  const rate = (over, key) => rules.loyaltyRate(svc(over), key, live, content.plans[key]);
  assert.deepStrictEqual(rate({}, 'signature'), { pct: 20, was: 59, price: 47, unit: 'month', change: content.plans.signature.loyalty.change, legal: null });
  assert.strictEqual(rate({ invoiceScheduledAmount: 49 }, 'critter').price, 39);
  assert.strictEqual(rate({ invoiceScheduledAmount: 89 }, 'club').price, 66); // 25%
  const t = rate({ invoiceScheduledAmount: 29 }, 'termite');
  assert.strictEqual(t.price, 23);
  assert.match(t.legal, /give up the termite damage warranty/);
  // Mosquito billed per treatment, or prepaid for the year (no schedule, $0).
  assert.deepStrictEqual([rate({ invoiceScheduledAmount: 0, regularAmount: 75 }, 'mosquito').price, rate({ invoiceScheduledAmount: 0, regularAmount: 75 }, 'mosquito').unit], [60, 'treatment']);
  assert.strictEqual(rate({ invoiceScheduledAmount: 0, regularAmount: 0 }, 'mosquito'), null);
  assert.strictEqual(rules.loyaltyRate(svc(), 'other', live, content.plans.other), null);
  const snap = snapshot([svc()]);
  assert.strictEqual(snap.page.plans[0].loyalty.price, 47);
  assert.match(snap.office[0].loyaltyOffice, /every 13 weeks/);
});

test('loyalty accepted: new rate and schedule for Steve; termite waiver note; keep-schedule option', () => {
  const snap = snapshot([svc({ serviceCategoryName: 'Carolina TermiteShield', invoiceScheduledAmount: 29, initialDiscount: 0, initialAmount: 1 })]);
  const raw = { token: snap.token, serviceId: '501', reason: 'price', feedback: '', offers: ['prepay', 'loyalty'], accepted: 'loyalty', details: { keepSchedule: true, techNotes: 'Check the garage' } };
  const r = rules.formResults({ raw, snapshot: snap, customer, nowMs, config: live, appointments: [appt(7, '2027-03-02', 'SVC_TICK_ACTIVE')] });
  assert.strictEqual(r.outcome, 'KEPT: loyalty rate $23/mo');
  assert.match(r.task.description, /Annual prepay - declined; Loyalty rate .* - ACCEPTED/);
  assert.match(r.task.description, /lower the recurring price to \$23 a month \(was \$29, 20% off\): update the invoice schedule amount\. Their agreement \(and any early-cancel fee\) stays as it is\. No prepay at this rate\./);
  assert.match(r.task.description, /Damage warranty waived/);
  assert.match(r.task.description, /No extra visit: the customer chose to stay on the regular schedule\. On the schedule: Tue Mar 2 Regular \(#7\)\./);
  assert.match(r.task.description, /for the next visit: "Check the garage"/);
  assert.strictEqual(r.waiverNote, '** DAMAGE WARRANTY WAIVED Dec 7, 2026: customer accepted a 20% price reduction ($29 -> $23 a month) on the cancel form and agreed to give up the termite damage warranty. Retreatment warranty only. Cancel form task 77. **');
  assert.match(r.slack, /No extra visit \(regular schedule\) \(note: "Check the garage"\)/);
  assert.strictEqual(r.confirmation, 'Thanks Sarah, your Carolina TermiteShield is now $23 a month, starting with your next bill. -Shelley, Catchy Pest Solutions');
  // Signature: no waiver; a picked day is booked.
  const s2 = snapshot([svc()]);
  const r2 = rules.formResults({ raw: { ...raw, token: s2.token, details: { visitDate: '2026-12-10' } }, snapshot: s2, customer, nowMs, config: live });
  assert.strictEqual(r2.waiverNote, null);
  assert.match(r2.task.description, /every 13 weeks \(4 visits a year, was 5\)/);
  assert.match(r2.task.description, /SCHEDULE THE NEXT VISIT on Thursday, Dec 10, 2026/);
  assert.match(r2.confirmation, /now \$47 a month, starting with your next bill\. Your next visit: Thursday, Dec 10\./);
});

test('next booked visit on the link; move books the first visit at the new home', () => {
  const snap = snapshot([svc()], { appointments: [appt(5, '2026-12-01', 'SVC_TICK_ACTIVE'), appt(6, '2027-01-12', 'SVC_TICK_ACTIVE'), appt(7, '2027-03-02', 'SVC_TICK_ACTIVE'), appt(8, '2026-12-20', 'SVC_TICK_ACTIVE', 'Regular', 999)] });
  assert.strictEqual(snap.page.plans[0].nextVisit, '2027-01-12');
  const raw = { token: snap.token, serviceId: '501', reason: 'moving', feedback: '', offers: ['move'], accepted: 'move', details: { newAddress: '9 Oak St, Weaverville', moveDate: '2027-01-04', visitDate: '2027-01-08', techNotes: 'New build' } };
  const r = rules.formResults({ raw, snapshot: snap, customer, nowMs, config: live });
  assert.match(r.task.description, /Move the plan to: 9 Oak St, Weaverville\. Moving Monday, Jan 4, 2027\./);
  assert.match(r.task.description, /SCHEDULE THE FIRST VISIT AT THE NEW HOME on Friday, Jan 8, 2027/);
  assert.match(r.task.description, /"New build"/);
  assert.match(r.confirmation, /First visit there: Friday, Jan 8\./);
  const keep = rules.formResults({ raw: { ...raw, details: { newAddress: '9 Oak St', keepSchedule: true } }, snapshot: snap, customer, nowMs, config: live });
  assert.match(keep.task.description, /No extra visit: the customer chose to stay on the regular schedule/);
  assert.match(keep.confirmation, /keep your regular schedule there\./);
});

test('formResults: "really just not needed" reads cleanly', () => {
  const snap = snapshot([svc()]);
  const r = rules.formResults({ raw: { token: snap.token, serviceId: '501', reason: 'notnow', probe: 'notnow', offers: ['freeze'], accepted: 'freeze', details: { freezeMonths: 4, restartMonth: 'April' } }, snapshot: snap, customer, nowMs, config: live });
  assert.match(r.task.description, /Reason: Don't need it right now \(asked again: really just not needed right now\)/);
  assert.strictEqual(r.confirmation, 'Thanks Sarah, your HomeShield Signature Pest Control is paused until April. No charges until then. -Shelley, Catchy Pest Solutions');
});

test('formResults: saves name the offer and what to do', () => {
  const snap = snapshot([svc()]);
  const run = (accepted, details) => rules.formResults({ raw: { token: snap.token, serviceId: '501', reason: 'results', offers: ['fix'], accepted, details }, snapshot: snap, customer, nowMs, config: live });
  const freeze = run('freeze', { freezeMonths: 3, restartMonth: 'March' });
  assert.strictEqual(freeze.outcome, 'KEPT: paused until March');
  assert.ok(freeze.saved);
  assert.match(freeze.task.description, /Freeze the service for 3 months/);
  const fix = run('fix', { visitDate: '2026-12-09', seeing: ['Ants'], where: 'Inside' });
  assert.match(fix.task.description, /Wednesday, Dec 9, 2026/);
  assert.match(fix.task.description, /second free visit/);
  assert.match(fix.task.description, /Seeing: Ants\. Where: Inside/);
  assert.match(run('prepay').task.description, /\$599 for the year/);
  assert.match(run('move', { newAddress: '9 Oak St, Greenville SC' }).task.description, /9 Oak St, Greenville SC/);
  for (const k of ['freeze', 'fix', 'eco', 'prepay', 'move', 'transfer']) assert.ok(!/text the customer/i.test(run(k, {}).task.description), k);
  assert.match(fix.confirmation, /free visit Wednesday, Dec 9\. You'll get your arrival window/);
  assert.match(run('prepay').confirmation, /\$599 for the year/);
  assert.match(run('better').confirmation, /manager is looking over your plan/);
});

test('formResults: test mode goes to Daniel, marked TEST', () => {
  const snap = snapshot([svc()]);
  const r = rules.formResults({ raw: { token: snap.token, serviceId: '501', reason: 'price', accepted: 'better', offers: ['prepay', 'better'] }, snapshot: snap, customer, nowMs, config: testing });
  assert.strictEqual(r.task.employeeId, '12883');
  assert.match(r.task.title, /^TEST Cancel form/);
  assert.match(r.slack, /^\[TEST\]/);
});

test('formResults: a service that is not on the link is refused', () => {
  const snap = snapshot([svc()]);
  assert.throws(() => rules.formResults({ raw: { serviceId: '999' }, snapshot: snap, customer, nowMs, config: live }), /not on this link/);
});

test('next business day skips weekends and holidays', () => {
  assert.match(rules.nextBusinessDayIso(cal.easternToMs('2026-12-04', '10:00')), /^2026-12-07T17:00/); // Fri -> Mon
  assert.match(rules.nextBusinessDayIso(cal.easternToMs('2026-12-23', '10:00')), /^2026-12-28T17:00/); // Christmas Eve/Day
});

test('contactMethodFor: the "Unknown" method first, else the fallback', () => {
  assert.strictEqual(rules.contactMethodFor([{ contactMethods: [{ contactMethodType: 'UNKNOWN', contactMethodId: 7 }] }], 3), '7');
  assert.strictEqual(rules.contactMethodFor([], 3), '3');
  assert.strictEqual(rules.contactMethodFor([], null), null);
});

test('linkEmail: same words as the text, a button, escaped', () => {
  const m = rules.linkEmail({ firstName: 'Sarah', url: 'https://catchypestsolutions.com/cancel/?t=abc', signerFirst: 'Shelley', hours: 24 });
  assert.strictEqual(m.subject, 'Your link to cancel or change your service');
  assert.match(m.text, /^Hi Sarah,/);
  assert.match(m.text, /expires in 24 hours/);
  assert.match(m.html, /href="https:\/\/catchypestsolutions\.com\/cancel\/\?t=abc"/);
  assert.match(m.html, /Open the form/);
  assert.match(m.html, /Shelley, Catchy Pest Solutions/);
  assert.match(rules.linkEmail({ firstName: null, url: 'u', signerFirst: null, hours: 24 }).text, /^Hi,[\s\S]*\nCatchy Pest Solutions\n/);
});

test('emailOf: only a real-looking address', () => {
  assert.deepStrictEqual(rules.emailOf({ primaryEmail: { address: ' a@b.co ', contactMethodId: 5 } }), { address: 'a@b.co', contactMethodId: '5' });
  assert.strictEqual(rules.emailOf({ primaryEmail: { address: 'none' } }), null);
  assert.strictEqual(rules.emailOf({}), null);
});

// ---------- office note on the Cancel Request task (Daniel, Dec 14, 2026) ----------

test('officeNote: what the office wrote, without the [AI TASK] notes', () => {
  const task = { description: 'sign as catchy pest solutions - no cancel fees.\nRefund settled.\n\n\n[AI TASK] Cancel link sent Mon. Closing this task.' };
  assert.strictEqual(rules.officeNote(task), 'sign as catchy pest solutions - no cancel fees.\nRefund settled.');
  assert.strictEqual(rules.officeNote({ description: '[AI TASK] No customer on this task.' }), '');
  assert.strictEqual(rules.officeNote({}), '');
});

test('buildSnapshot: noFee waives the $50 on the page; the office note stays off the page', () => {
  const task = { taskId: 77, description: 'Refund already settled. Do not send any cancel fees.' };
  assert.strictEqual(snapshot([svc()], { task }).page.plans[0].fee, 50);
  const snap = snapshot([svc()], { task, noFee: true });
  assert.strictEqual(snap.page.plans[0].fee, 0);
  assert.strictEqual(snap.page.plans[0].feeThrough, null);
  assert.match(snap.office[0].feeReason, /waived by the office/);
  assert.strictEqual(snap.officeNote, 'Refund already settled. Do not send any cancel fees.');
  assert.ok(!JSON.stringify(snap.page).includes('Refund'));
  assert.strictEqual(snapshot([svc()]).officeNote, null);
});

test('formResults: the office note goes to Steve and Slack; company signature on the confirmation', () => {
  const snap = snapshot([svc()], { task: { taskId: 77, description: 'Refund already settled.' }, signer: null, noFee: true });
  const r = rules.formResults({
    raw: { token: snap.token, serviceId: '501', reason: 'price', offers: ['prepay', 'better'], accepted: null, details: { finalDate: '2026-12-10' } },
    snapshot: snap, customer, nowMs, config: live,
  });
  assert.match(r.task.description, /Office note on the Cancel Request task: "Refund already settled\."/);
  assert.match(r.slack, /Office note on the task: "Refund already settled\."/);
  assert.match(r.confirmation, / -Catchy Pest Solutions$/);
  assert.strictEqual(r.bill.fee, 0);
});

// ---------- final visit tech note (Daniel, Dec 16, 2026) ----------

test('final visit note: rodent OR termite stations by plan, never both', () => {
  assert.strictEqual(rules.finalVisitNote('critter'), 'FINAL VISIT - REMOVE ALL RODENT STATIONS - perform complimentary final service if customer would like.');
  assert.strictEqual(rules.finalVisitNote('termite'), 'FINAL VISIT - REMOVE ALL TERMITE STATIONS - perform complimentary final service if customer would like.');
  assert.strictEqual(rules.finalVisitNote('club'), 'FINAL VISIT - REMOVE ALL STATIONS ON THE PROPERTY - perform complimentary final service if customer would like.');
  assert.strictEqual(rules.finalVisitNote('signature'), 'FINAL VISIT - perform complimentary final service if customer would like.');
  for (const k of ['critter', 'termite', 'club', 'signature', 'mosquito', 'other']) assert.ok(!/RODENT\/TERMITE/.test(rules.finalVisitNote(k)));
  const s = svc({ serviceCategoryName: 'Carolina TermiteShield' });
  const snap = snapshot([s]);
  const r = rules.formResults({ raw: cancelRaw(snap, { finalDate: '2026-12-10' }), snapshot: snap, customer, nowMs, config: live });
  assert.match(r.task.description, /REMOVE ALL TERMITE STATIONS/);
  assert.ok(!/RODENT/.test(r.task.description));
});

// ---------- freeze form (Daniel, Dec 16, 2026) ----------

test('freeze link: pause wording, no cancel; own markers; either marker counts as sent', () => {
  const t = rules.linkText({ firstName: 'Sarah', url: 'u', signerFirst: null, hours: 24, mode: 'freeze' });
  assert.match(t, /^Hi Sarah, here's your link to pause your service with us: u/);
  assert.ok(!/cancel/i.test(t));
  const e = rules.linkEmail({ firstName: 'Sarah', url: 'u', signerFirst: null, hours: 24, mode: 'freeze' });
  assert.strictEqual(e.subject, 'Your link to pause your service');
  assert.ok(!/cancel/i.test(e.text + e.html));
  assert.strictEqual(rules.sentMarker(7, 'freeze'), '[AI TASK] Freeze form sent (task 7)');
  assert.strictEqual(rules.sentMarker(7), '[AI TASK] Cancel form sent (task 7)');
  assert.ok(rules.sentBefore([{ subject: '[AI TASK] Freeze form sent (task 7)' }], 7));
  assert.ok(rules.sentBefore([{ subject: '[AI TASK] Cancel form sent (task 7)' }], 7));
  assert.ok(!rules.sentBefore([{ subject: '[AI TASK] Cancel form sent (task 8)' }], 7));
});

test('freeze snapshot: mode on the page and every plan; no fee, loyalty or prepay', () => {
  const snap = snapshot([svc()], { mode: 'freeze' });
  assert.strictEqual(snap.mode, 'freeze');
  assert.strictEqual(snap.page.mode, 'freeze');
  const p = snap.page.plans[0];
  assert.strictEqual(p.mode, 'freeze');
  assert.strictEqual(p.fee, 0);
  assert.strictEqual(p.loyalty, null);
  assert.strictEqual(p.prepay, null);
  assert.strictEqual(snapshot([svc()]).page.plans[0].mode, 'cancel');
  assert.throws(() => snapshot([svc()], { mode: 'nope' }));
});

test('freeze results: always a pause for Steve, no cancel steps, freeze markers', () => {
  const snap = snapshot([svc()], { mode: 'freeze' });
  // Even if the page sent something else, the freeze form only pauses.
  const raw = { token: snap.token, serviceId: '501', reason: 'price', feedback: 'Away for the winter', offers: ['loyalty'], accepted: null, details: { freezeMonths: 3, restartMonth: 'March', finalDate: '2026-12-10' } };
  const r = rules.formResults({ raw, snapshot: snap, customer, nowMs, config: live });
  assert.strictEqual(r.form, 'Freeze form');
  assert.strictEqual(r.outcome, 'PAUSED until March');
  assert.strictEqual(r.bill, null);
  assert.strictEqual(r.task.title, 'Freeze form: PAUSED until March (HomeShield Signature Pest Control)');
  assert.match(r.task.description, /finished the freeze form/);
  assert.match(r.task.description, /Freeze the service for 3 months: no charges and no visits until March/);
  assert.match(r.task.description, /Note from the customer: "Away for the winter"/);
  assert.ok(!/FINAL|early-cancel|Offers:|Reason:/.test(r.task.description));
  assert.strictEqual(r.communication.subject, '[AI TASK] Freeze form completed (task 77, service 501)');
  assert.match(r.slack, /^Freeze form: \*Sarah Lee\*/);
  assert.match(r.confirmation, /paused until March\. No charges until then\./);
  const noLen = rules.formResults({ raw: { ...raw, details: {} }, snapshot: snap, customer, nowMs, config: live });
  assert.match(noLen.task.description, /without a length\. Call them/);
  assert.match(noLen.confirmation, /We'll be in touch to confirm the dates/);
});

test('page script has no ampersand (WordPress rewrites it to &#038; and the script dies)', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'wordpress', 'cancel-page.html'), 'utf8');
  const script = html.slice(html.indexOf('<script>'), html.indexOf('</script>'));
  assert.ok(script.length > 1000);
  const bad = script.split('\n').filter((l) => l.includes(String.fromCharCode(38)));
  assert.deepStrictEqual(bad, []);
});

test('expiredLinks: logs expired unfinished links once, skips finished, open, newer and test links', () => {
  const now = Date.parse('2026-12-19T15:00:00Z');
  const rec = (over) => ({ taskId: '1', customerId: '10', createdAt: '2026-12-17T15:00:00Z', expiresAt: '2026-12-18T15:00:00Z', testMode: false, page: { firstName: 'A', plans: [{ name: 'Signature' }] }, ...over });
  const records = [
    rec({ taskId: '1', customerId: '10' }), // expired, nothing on the tab -> log
    rec({ taskId: '2', customerId: '20' }), // finished
    rec({ taskId: '3', customerId: '30', expiresAt: '2026-12-20T15:00:00Z' }), // still open
    rec({ taskId: '4', customerId: '40' }), // already logged
    rec({ taskId: '5', customerId: '50', testMode: true }), // test link
    rec({ taskId: '6', customerId: '60' }), // older link, a newer one went out
    rec({ taskId: '7', customerId: '60', createdAt: '2026-12-17T16:00:00Z' }),
    rec({ taskId: '8', customerId: '80', page: { plans: [{ name: 'Signature', mode: 'freeze' }] } }),
  ];
  const comms = {
    20: [{ subject: `${rules.doneMarker('2', 501)}`, date: '2026-12-17T16:00:00' }],
    40: [{ subject: rules.expiredMarker('4') }],
  };
  const out = Object.fromEntries(rules.expiredLinks(records, (id) => comms[id] || [], now).map((d) => [d.record.taskId, d]));
  assert.strictEqual(out['1'].action, 'log');
  assert.strictEqual(out['2'].action, 'skip');
  assert.strictEqual(out['3'].action, 'skip');
  assert.strictEqual(out['4'].action, 'skip');
  assert.strictEqual(out['5'], undefined);
  assert.strictEqual(out['6'].action, 'skip');
  assert.strictEqual(out['7'].action, 'log');
  assert.strictEqual(out['8'].mode, 'freeze');
  assert.strictEqual(rules.expiredMarker('8', 'freeze'), '[AI TASK] Freeze form not finished (task 8)');
  const note = rules.expiredNote({ record: records[0], mode: 'cancel', sentLabel: 'Thu, Dec 17 10:00 AM', expiredLabel: 'Fri, Dec 18 10:00 AM' });
  assert.match(note, /didn't finish the cancel form/);
  assert.match(note, /Signature is still active/);
});
