const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const cal = require('../../src/callReview/calendar');
const { schedule, inQuietHours } = require('../lib/schedule');
const lead = require('../lib/lead');
const { parseAtsCommunication } = require('../lib/briostack');
const { parseVoicemailEmail, subjectPhone } = require('../lib/voicemail');
const { renderString, escapeHtml } = require('../lib/template');
const { buildMime } = require('../lib/google');
const { viewModel, money, programFor } = require('../render');
const { emailBlocks, logContent, findUnknownContactMethod, createLogEntry, TEST_PREFIX } = require('../send');

const et = (date, time) => cal.easternToMs(date, time);
const NOT_BOOKED = ['Leads Marketing', 'Quote - Critter Control', 'Quote - Signature Pest', 'Quote - TermiteShield'];

test('schedule: daytime and evening send now, any day, and offer the next two business days', () => {
  // Wednesday 2 PM and 8:30 PM: send now, offer tomorrow and Friday.
  for (const t of ['14:00', '20:30']) {
    assert.deepStrictEqual(schedule(et('2026-10-21', t)), { textSendAt: null, closeDays: ['tomorrow', 'Friday'], closeDates: ['2026-10-22', '2026-10-23'] });
  }
  // Friday: Monday and Tuesday. Saturday: also sends now.
  assert.deepStrictEqual(schedule(et('2026-10-23', '17:30')).closeDays, ['Monday', 'Tuesday']);
  assert.deepStrictEqual(schedule(et('2026-10-24', '11:00')), { textSendAt: null, closeDays: ['Monday', 'Tuesday'], closeDates: ['2026-10-26', '2026-10-27'] });
});

test('schedule: overnight automatic leads wait until 8 AM; records the office created never wait', () => {
  // A website lead at 11 PM Wednesday waits until 8 AM Thursday; the email went Wednesday, so day names.
  const late = schedule(et('2026-10-21', '23:00'));
  assert.strictEqual(late.textSendAt, '2026-10-22T08:00:00.000-04:00');
  assert.deepStrictEqual(late.closeDays, ['Friday', 'Monday']);
  // At 6:15 AM it goes at 8 AM the same day, so "tomorrow" still reads right.
  const early = schedule(et('2026-10-22', '06:15'));
  assert.strictEqual(early.textSendAt, '2026-10-22T08:00:00.000-04:00');
  assert.deepStrictEqual(early.closeDays, ['tomorrow', 'Monday']);
  // Steve created it at 11 PM: send now.
  assert.strictEqual(schedule(et('2026-10-21', '23:00'), { createdByStaff: true }).textSendAt, null);
  assert.strictEqual(inQuietHours(et('2026-10-21', '21:00')), true);
  assert.strictEqual(inQuietHours(et('2026-10-21', '08:00')), false);
  assert.strictEqual(inQuietHours(et('2026-10-21', '20:59')), false);
});

test('schedule: holidays are skipped when offering days (Thanksgiving and Black Friday)', () => {
  const s = schedule(et('2026-11-25', '15:00')); // Wednesday before Thanksgiving
  assert.strictEqual(s.textSendAt, null);
  assert.deepStrictEqual(s.closeDays, ['Monday', 'Tuesday']);
});

test('payload: the real Briostack shape gives the customer and who created it', () => {
  const real = JSON.stringify({ resource: { customerId: '19734', firstName: 'R' }, 'resource-uri': 'https://x/rest/v1/customers/19734', 'initiator-uri': 'https://x/rest/v1/employees/16195', event: 'WHEVENT_CUSTOMER_CREATE', timestamp: '2026-10-26T15:18:52-06:00' });
  assert.strictEqual(lead.customerIdFromPayload(real), '19734');
  assert.strictEqual(lead.initiatorFromPayload(real), '16195');
  assert.strictEqual(lead.initiatorFromPayload(JSON.stringify(real)), '16195');
  assert.strictEqual(lead.initiatorFromPayload('{"customerId":"1"}'), null);
});

test('payload: customer ID from the likely webhook shapes', () => {
  assert.strictEqual(lead.customerIdFromPayload('{"customerId":"19697"}'), '19697');
  assert.strictEqual(lead.customerIdFromPayload({ event: 'WHEVENT_CUSTOMER_CREATE', data: { customer: { customerId: 12345 } } }), '12345');
  assert.strictEqual(lead.customerIdFromPayload({ resourceType: 'CUSTOMER', id: '777' }), '777');
  assert.strictEqual(lead.customerIdFromPayload({ payload: '{"customer_id": 42}' }), '42');
  assert.strictEqual(lead.customerIdFromPayload('not json customerId=9'), '9');
  assert.strictEqual(lead.customerIdFromPayload({ leadId: 5 }), null);
});

test('services: quotes and Leads Marketing are not booked, names trimmed, scratched ignored', () => {
  const services = [
    { serviceId: 1, serviceCategoryName: 'Quote - TermiteShield ', statusId: 'CSC_PENDING', initialAmount: 0, regularAmount: 797 },
    { serviceId: 2, serviceCategoryName: 'HomeShield - Signature Pest Control', statusId: 'CSC_SCRATCH', initialAmount: 347 },
  ];
  const appts = [{ serviceId: 1, appointmentTypeName: 'Place Holder', statusId: 'SVC_TICK_ACTIVE', appointmentDate: '2026-11-04', price: 797 }];
  const r = lead.servicesInfo(services, appts, NOT_BOOKED);
  assert.strictEqual(r.booked, false);
  assert.deepStrictEqual(r.services.map((s) => [s.category, s.price, s.appointmentDate]), [['Quote - TermiteShield', '$797', null]]);
});

test('services: a real service is booked, with its appointment day and arrival window', () => {
  const services = [
    { serviceId: 1, serviceCategoryName: 'Leads Marketing', statusId: 'CSC_SCRATCH' },
    { serviceId: 2, serviceCategoryName: 'Carolina TermiteShield', statusId: 'CSC_PENDING', initialAmount: 847, initialDiscount: 50, regularAmount: 29 },
  ];
  const appts = [
    { serviceId: 2, appointmentTypeName: 'Treatment', statusId: 'SVC_TICK_ACTIVE', appointmentDate: '2026-10-27', arrivalFrom: '11:00:00', arrivalThru: '13:00:00' },
  ];
  const r = lead.servicesInfo(services, appts, NOT_BOOKED);
  assert.strictEqual(r.booked, true);
  assert.deepStrictEqual(r.services[0], {
    category: 'Carolina TermiteShield', booked: true, commercial: false, status: 'CSC_PENDING', price: '$797', discount: '$50', recurringPrice: '$29',
    appointmentDate: '2026-10-27', appointmentDay: 'Tuesday, Oct 27', timeWindow: '11 AM–1 PM', createdAt: null,
    serviceId: '2', initialAmount: 797, discountAmount: 50, appointmentPrice: null, salesRep: null, initialInstructions: null, regularInstructions: null,
  });
  assert.strictEqual(lead.timeWindow({ arrivalFrom: '08:00:00', arrivalThru: '10:30:00' }), '8–10:30 AM');
});

test('services: instructions and sales rep come from the service detail record', () => {
  const services = [{ serviceId: 7, serviceCategoryName: 'One Time Service', statusId: 'CSC_PENDING', initialAmount: 247, primarySalesRepId: '16635', primarySalesRepName: 'B, Steve' }];
  const details = { 7: { initialServiceInstructions: ' Customer requests help with: Roaches\r\nKitchen only ', regularServiceInstructions: 'Gate code 1234', primarySalesRepId: '16635', primarySalesRepName: 'B, Steve' } };
  const [s] = lead.servicesInfo(services, [], NOT_BOOKED, details).services;
  assert.strictEqual(s.initialInstructions, 'Customer requests help with: Roaches\nKitchen only');
  assert.strictEqual(s.regularInstructions, 'Gate code 1234');
  assert.deepStrictEqual(s.salesRep, { employeeId: '16635', name: 'Steve B' });
  assert.strictEqual(s.initialAmount, 247);
  assert.deepStrictEqual(lead.serviceInstructions({ initialServiceInstructions: '  ' }), { initial: null, regular: null });
});

test('commission: 4% of the booked initial fee to the sales rep; quotes, remediation and Daniel never DM', () => {
  const payroll = {
    officeRate: 0.04,
    noCommissionCategories: ['Quote - Signature Pest'],
    excludedCategories: ['Remediation & Specialty Services'],
    officeReps: [
      { id: '16635', fullName: 'Steve Barona', name: 'Steve B', first: 'Steve', slack: 'U_STEVE' },
      { id: '16195', fullName: 'Shelley Heaton', name: 'Shelley', first: 'Shelley', slack: 'U_SHELLEY' },
      { id: '12883', fullName: 'Daniel Wilde', name: 'Daniel W.', first: 'Daniel', slack: 'U_DANIEL', noDm: true },
    ],
  };
  const svc = (category, initialAmount, salesRep, booked = true) => ({ category, booked, initialAmount, salesRep });
  const steve = { employeeId: '16635', name: 'Steve B' };
  const r = lead.commissionEstimate({ services: [svc('One Time Service', 247, steve), svc('HomeShield - Critter Control', 647, steve), svc('Remediation and Specialty Services', 2000, steve), svc('Quote - Signature Pest', null, steve, false)] }, payroll);
  assert.deepStrictEqual(r.reps, [{ name: 'Steve', slackUserId: 'U_STEVE', dm: true, services: [
    { category: 'One Time Service', initialFee: 247, commission: 9.88 },
    { category: 'HomeShield - Critter Control', initialFee: 647, commission: 25.88 },
  ], total: 35.76 }]);
  // No rep on the service: whoever created the customer.
  const c = lead.commissionEstimate({ services: [svc('Catchy Club', 997, null)], createdBy: { employeeId: '16195', name: 'Shelley', person: true } }, payroll);
  assert.strictEqual(c.reps[0].slackUserId, 'U_SHELLEY');
  assert.strictEqual(c.reps[0].total, 39.88);
  const d = lead.commissionEstimate({ services: [svc('Catchy Club', 997, { employeeId: '12883', name: 'Daniel Wilde' })] }, payroll);
  assert.strictEqual(d.reps[0].dm, false);
  assert.strictEqual(lead.commissionEstimate({ services: [svc('Quote - Signature Pest', null, steve, false)] }, payroll), null);
});

test('service trigger: the service ID from a service-create payload; none from a customer-create one', () => {
  const svcPayload = JSON.stringify({ resource: { serviceId: '30551', customerId: '19997', serviceCategoryName: 'Carolina TermiteShield' }, 'resource-uri': 'https://x.briostack.io/rest/v1/customers/19997/services/30551', 'initiator-uri': 'https://x.briostack.io/rest/v1/employees/16195', event: 'WHEVENT_SERVICE_CREATE' });
  assert.strictEqual(lead.serviceIdFromPayload(svcPayload), '30551');
  assert.strictEqual(lead.customerIdFromPayload(svcPayload), '19997');
  assert.strictEqual(lead.eventFromPayload(svcPayload), 'WHEVENT_SERVICE_CREATE');
  assert.strictEqual(lead.serviceIdFromPayload(JSON.stringify({ resource: { id: 77 }, 'resource-uri': '.../rest/v1/services/77', event: 'WHEVENT_SERVICE_CREATE' })), '77');
  const custPayload = fs.readFileSync(path.join(__dirname, 'fixtures', 'sample-booked.json'), 'utf8');
  assert.strictEqual(lead.serviceIdFromPayload(JSON.stringify({ resource: { customerId: '19999' }, event: 'WHEVENT_CUSTOMER_CREATE' })), null);
  assert.ok(custPayload.length > 0);
});

test('service trigger: the batch is the new service and any entered with it; older services make an existing customer', () => {
  const NB = ['Leads Marketing', 'Quote - Signature Pest'];
  const services = [
    { serviceId: 1, serviceCategoryName: 'HomeShield - Signature Pest Control', statusId: 'CSC_ACTIVE', createdDate: '2025-04-02T10:00:00-04:00' },
    { serviceId: 2, serviceCategoryName: 'Quote - Signature Pest', statusId: 'CSC_SCRATCH', createdDate: '2026-12-01T10:00:00-05:00' },
    { serviceId: 3, serviceCategoryName: 'Carolina TermiteShield', statusId: 'CSC_PENDING', createdDate: '2026-12-08T14:00:00-05:00' },
    { serviceId: 4, serviceCategoryName: 'Mosquito Plus', statusId: 'CSC_PENDING', createdDate: '2026-12-08T13:45:00-05:00' },
  ];
  const { batch, others } = lead.splitServices(services, '3');
  assert.deepStrictEqual(batch.map((x) => x.serviceId), [3, 4]);
  assert.deepStrictEqual(others.map((x) => x.serviceId), [1]);
  const a = lead.accountInfo(others, NB);
  assert.strictEqual(a.existingCustomer, true);
  assert.strictEqual(a.customerSince, '2025-04-02');
  // A quote lead booking later is not an existing customer.
  assert.strictEqual(lead.accountInfo([{ serviceCategoryName: 'Quote - Signature Pest', statusId: 'CSC_PENDING' }], NB).existingCustomer, false);
  // Customer-create payload: every live service, as before.
  assert.deepStrictEqual(lead.splitServices(services, null).batch.map((x) => x.serviceId), [1, 3, 4]);
});

test('already sent: a service-create run only counts follow-ups logged since its service was created', () => {
  const old = [{ subject: '[AI FOLLOW-UP] Text', date: '2026-03-01T10:00:00-05:00' }];
  const since = Date.parse('2026-12-08T14:00:00-05:00');
  assert.strictEqual(lead.alreadySent(old), true);
  assert.strictEqual(lead.alreadySent(old, since), false);
  assert.strictEqual(lead.alreadySent([{ subject: '[AI FOLLOW-UP] Text', date: '2026-12-08T14:25:00-05:00' }], since), true);
});

test('commission: a credit the office took off the first appointment lowers the base', () => {
  const payroll = { officeRate: 0.04, officeReps: [{ id: '16195', first: 'Shelley', fullName: 'Shelley Heaton', slack: 'U_SH' }] };
  const plan = { category: 'HomeShield - Signature Pest Control', booked: true, initialAmount: 347, salesRep: { employeeId: '16195' } };
  // One Time Service credit: the office changed the initial appointment to $100.
  assert.deepStrictEqual(lead.commissionEstimate({ services: [{ ...plan, appointmentPrice: 100 }] }, payroll).reps[0].services, [{ category: 'HomeShield - Signature Pest Control', initialFee: 347, appointmentPrice: 100, commission: 4 }]);
  // No credit: the appointment carries the full fee.
  assert.strictEqual(lead.commissionEstimate({ services: [{ ...plan, appointmentPrice: 347 }] }, payroll).reps[0].total, 13.88);
  // No appointment price: the service's fee. Fully credited ($0): no kudos.
  assert.strictEqual(lead.commissionEstimate({ services: [{ ...plan, appointmentPrice: null }] }, payroll).reps[0].total, 13.88);
  assert.strictEqual(lead.commissionEstimate({ services: [{ ...plan, appointmentPrice: 0 }] }, payroll), null);
});

test('signer: a service added with no call is signed by its sales rep when nobody else fits', () => {
  const cfg = { staff: { 102: { name: 'Shelley' }, 103: { name: 'Steve' } } };
  assert.deepStrictEqual(lead.pickSigner({ createdBy: { person: true, name: 'Aaron Tech' }, salesRepName: 'Shelley' }, cfg), { name: 'Shelley', reason: "the service's sales rep" });
  assert.strictEqual(lead.pickSigner({ salesRepName: 'Aaron' }, cfg), null);
});

test('services: a commercial category is flagged so the call decides whether it is booked', () => {
  const services = [{ serviceId: 1, serviceCategoryName: 'Commercial General Pest Control', statusId: 'CSC_PENDING' }];
  const r = lead.servicesInfo(services, [], NOT_BOOKED);
  assert.strictEqual(r.commercial, true);
  assert.strictEqual(r.services[0].commercial, true);
});

test('creation time: dateAcquired unless it was reset to midnight', () => {
  const s = [{ createdDate: '2026-10-21T10:55:33.206-06:00' }];
  assert.strictEqual(lead.creationMs('2026-10-21T00:00:00.000-06:00', s, []), Date.parse('2026-10-21T10:55:33.206-06:00'));
  assert.strictEqual(lead.creationMs('2026-10-21T10:55:32.012-06:00', s, []), Date.parse('2026-10-21T10:55:32.012-06:00'));
  assert.strictEqual(lead.creationMs(null, [], []), null);
});

test('contact: E.164 mobile, blank first name, address', () => {
  const info = lead.customerInfo({
    customerId: '9', firstName: null, lastName: 'Jane Doe ', primaryPhone: { number: '+18285550100', textNotifications: true, contactMethodId: '1' },
    primaryEmail: { address: ' jane@example.com ', contactMethodId: '2' }, primaryAddress: { address: '1 Main St', city: 'Asheville', stateOrProvince: 'NC', postalCode: '28803' },
  });
  assert.strictEqual(info.firstName, null);
  assert.strictEqual(info.name, 'Jane Doe');
  assert.strictEqual(info.mobile, '+18285550100');
  assert.strictEqual(info.email, 'jane@example.com');
  assert.strictEqual(info.serviceAddress, '1 Main St, Asheville, NC 28803');
  assert.deepStrictEqual(info.phones10, ['8285550100']);
});

test('already sent: live or TEST log entries both count', () => {
  assert.strictEqual(lead.alreadySent([{ subject: 'Incoming Call from (828) 555-0100' }]), false);
  assert.strictEqual(lead.alreadySent([{ subject: '[AI FOLLOW-UP] Text' }]), true);
  assert.strictEqual(lead.alreadySent([{ subject: `${TEST_PREFIX} Email` }]), true);
});

test('main call: the one in progress when the record was created, else the nearest', () => {
  const created = Date.parse('2026-10-21T13:38:00-04:00');
  const c = (id, start, end, talkSec) => ({ id, startMs: Date.parse(`2026-10-21T${start}:00-04:00`), endMs: Date.parse(`2026-10-21T${end}:00-04:00`), talkSec });
  const calls = [c('early', '10:00', '10:05', 300), c('during', '13:32', '13:40', 400), c('short', '13:36', '13:37', 30)];
  assert.strictEqual(lead.pickMainCall(calls, created).id, 'during');
  assert.strictEqual(lead.pickMainCall([c('early', '10:00', '10:05', 300), c('later', '15:00', '15:02', 90)], created).id, 'early');
  assert.strictEqual(lead.pickMainCall([], created), null);
  assert.strictEqual(lead.isConversation({ direction: 'inbound', answered: true, talkSec: 261 }), true);
  assert.strictEqual(lead.isConversation({ direction: 'inbound', answered: false, talkSec: 0 }), false);
  assert.strictEqual(lead.isConversation({ direction: 'outbound', talkSec: 8 }), false);
});

test('ATS copy on the Communications tab parses into summary, transcript and extension', () => {
  const content = 'Incoming Call\nCall Started: 10/21/2026 1:32PM EDT\nCall Answered: 10/21/2026 1:32PM EDT\nCaller Name: Jane Doe\nPhone Number Dialed: (828) 263-4804\nAnswered by Extension: 103\n\n\nCall Summary:\nA caller asked about ants.\n\nTranscription: Speaker 0: Catchy Pest, this is Steve.\nSpeaker 1: Hi.';
  assert.deepStrictEqual(parseAtsCommunication(content), {
    summary: 'A caller asked about ants.',
    transcription: 'Speaker 0: Catchy Pest, this is Steve.\nSpeaker 1: Hi.',
    ext: 103,
    direction: 'inbound',
  });
  assert.strictEqual(parseAtsCommunication('no transcript here'), null);
});

test('voicemail email: both layouts give the number, mailbox and transcription', () => {
  const tail = '<p>Listen by opening the enclosed attachment.</p><p>Sent by Affiliated Technology Solutions</p>';
  const a = parseVoicemailEmail({
    subject: 'V-Mail from WIRELESS CALLER (828) 555-0142 to Steve Barona 103',
    html: `<div>You have a new voice mail from (828) 555-0142 (WIRELESS CALLER) .</div><div>Your transcribed message: Hi, it&#39;s Jane. Listen, I&#39;d like a quote. Thank you.</div>${tail}`,
    internalDate: '1793120000000',
  });
  assert.deepStrictEqual(a, {
    at: 1793120000000,
    phone10: '8285550142',
    callerIdName: 'WIRELESS CALLER',
    mailbox: 'Steve Barona 103',
    mailboxExt: 103,
    transcription: "Hi, it's Jane. Listen, I'd like a quote. Thank you.",
  });
  const b = parseVoicemailEmail({ subject: '', html: `You have a new voice mail from (828) 555-0142 (DOE JANE)<br>Call me back about the ants please.${tail}`, internalDate: 5 });
  assert.strictEqual(b.phone10, '8285550142');
  assert.strictEqual(b.callerIdName, 'DOE JANE');
  assert.strictEqual(b.mailbox, null);
  assert.strictEqual(b.transcription, 'Call me back about the ants please.');
  assert.strictEqual(parseVoicemailEmail({ subject: 'Your invoice', html: '<p>Thanks</p>' }), null);
  assert.strictEqual(subjectPhone('V-Mail from WIRELESS CALLER (828) 555-0142 to Steve Barona 103'), '8285550142');
  assert.strictEqual(subjectPhone('Your invoice'), null);
});

test('history start: 24 hours back, or the previous business day over weekends and holidays', () => {
  const back = (iso) => cal.easternIso(lead.historyStart(Date.parse(iso)));
  assert.strictEqual(back('2026-10-27T10:00:00-04:00'), '2026-10-26T10:00:00.000-04:00'); // Tuesday: 24h
  assert.strictEqual(back('2026-10-26T10:00:00-04:00'), '2026-10-23T10:00:00.000-04:00'); // Monday: back to Friday
  assert.strictEqual(back('2026-10-25T16:00:00-04:00'), '2026-10-23T16:00:00.000-04:00'); // Sunday: Friday
  assert.strictEqual(back('2026-09-08T08:15:00-04:00'), '2026-09-04T08:15:00.000-04:00'); // after Labor Day: Friday
});

test('call outcomes: answered, missed, and callbacks nobody picked up', () => {
  const config = { staff: { 103: { name: 'Steve' } } };
  assert.strictEqual(lead.callOutcome({ direction: 'inbound', answered: true, talkSec: 240, agent: 103 }, config), 'they called, Steve answered (4 min)');
  assert.strictEqual(lead.callOutcome({ direction: 'inbound', answered: false, outcome: 'voicemail' }, config), 'they called, nobody answered: went to voicemail');
  assert.strictEqual(lead.callOutcome({ direction: 'outbound', talkSec: 12, agent: 103 }, config), 'Steve called them, no answer');
  assert.strictEqual(lead.callOutcome({ direction: 'outbound', talkSec: 95 }, config), 'the office called them (2 min)');
});

test('signer: who talked with them, else who called back, else the voicemail box, else who created the record', () => {
  const config = { staff: { 101: { name: 'Daniel' }, 102: { name: 'Shelley' }, 103: { name: 'Steve' } } };
  const shelley = { employeeId: '16195', name: 'Shelley', person: true };
  const calls = [
    { direction: 'outbound', agent: 102, startMs: 1000 },
    { direction: 'outbound', agent: 103, startMs: 2000 },
    { direction: 'inbound', agent: 102, startMs: 3000 },
  ];
  const voicemails = [{ at: 500, mailboxExt: 102 }];
  assert.deepStrictEqual(lead.pickSigner({ main: { direction: 'inbound' }, mainStaff: 'Daniel', calls, voicemails, createdBy: shelley }, config), { name: 'Daniel', reason: 'took their call (main call)' });
  assert.deepStrictEqual(lead.pickSigner({ main: { direction: 'outbound' }, mainStaff: 'Steve', calls, voicemails }, config), { name: 'Steve', reason: 'called them (main call)' });
  assert.deepStrictEqual(lead.pickSigner({ calls, voicemails, createdBy: shelley }, config), { name: 'Steve', reason: 'called them back' });
  assert.deepStrictEqual(lead.pickSigner({ calls: [], voicemails, createdBy: null }, config), { name: 'Shelley', reason: 'their voicemail went to this mailbox' });
  // The main line's mailbox isn't a person; the record's creator signs.
  assert.deepStrictEqual(lead.pickSigner({ voicemails: [{ at: 1, mailboxExt: 100 }], createdBy: shelley }, config), { name: 'Shelley', reason: 'created the record' });
  // Automatic web leads and people outside the office don't sign.
  assert.strictEqual(lead.pickSigner({ createdBy: { name: 'Leads Nurture', person: false } }, config), null);
  assert.strictEqual(lead.pickSigner({ createdBy: { name: 'Tech Person', person: true } }, config), null);
});

test('notes: emails sent from Briostack become plain text', () => {
  const content = 'Please sign: Signature\r\nEmail sent to a@b.com:\r\n---Email Body---\r\n<!DOCTYPE HTML><html><head><style>p{margin:0}</style></head><body><p>Hi Sean,</p><p>Please sign &amp; return.</p></body></html>';
  assert.strictEqual(lead.noteText(content), 'Please sign: Signature\nEmail sent to a@b.com:\n---Email Body---\nHi Sean, Please sign & return.');
  assert.strictEqual(lead.noteText('Text Message  \nHi Brooke'), 'Text Message\nHi Brooke');
});

test('history: calls, voicemails, notes and texts in time order, open tasks last', () => {
  const config = { staff: { 103: { name: 'Steve' } } };
  const at = (time) => Date.parse(`2026-10-26T${time}:00-04:00`);
  const calls = [
    { id: 'c2', direction: 'outbound', talkSec: 300, agent: 103, startMs: at('16:00'), endMs: at('16:05') },
    { id: 'c1', direction: 'inbound', answered: false, outcome: 'voicemail', startMs: at('09:00'), endMs: at('09:01') },
  ];
  const text = lead.historyText(
    {
      calls,
      mainId: 'c2',
      transcripts: new Map([['c2', { summary: 'Quoted Signature.', transcription: 'Speaker 0: Hi.' }]]),
      voicemails: [{ at: at('09:01'), mailbox: 'Steve Barona 103', transcription: 'Please call me back.' }],
      notes: [
        { at: at('17:00'), inbound: true, type: 'text', text: 'Thanks!' },
        { at: at('12:00'), inbound: false, by: 'Shelley', type: 'note', subject: 'Left message', text: 'No answer.' },
      ],
      tasks: [{ title: 'Call back', description: 'Wants Thursday.' }],
    },
    config,
  );
  const order = ['nobody answered', 'voicemail they left for Steve Barona 103', 'note logged by Shelley', 'Steve called them (5 min) (main call)', 'text from the customer', 'Open Briostack task: Call back'];
  const positions = order.map((s) => text.indexOf(s));
  assert.ok(positions.every((p) => p >= 0), positions.join());
  assert.deepStrictEqual([...positions].sort((x, y) => x - y), positions);
  assert.ok(text.includes('Summary: Quoted Signature.\n\nTranscript:\nSpeaker 0: Hi.'));
  assert.ok(text.includes('Please call me back.') && text.includes('Wants Thursday.'));
});

test('template: escaping, sections, lists, and no re-reading of customer text', () => {
  assert.strictEqual(escapeHtml('<b>"x" & {{y}}</b>'), '&lt;b&gt;&quot;x&quot; &amp; &#123;&#123;y}}&lt;/b&gt;');
  const out = renderString('{{#items}}<li>{{.}}</li>{{/items}}{{^none}}empty{{/none}}{{#obj}}{{a}}{{/obj}}', [{ items: ['a', '{{#x}}'], none: [], obj: { a: 1 } }]);
  assert.strictEqual(out, '<li>a</li><li>&#123;&#123;#x}}</li>empty1');
});

test('render: prices become whole dollars, discounts need was-prices, one option works', () => {
  assert.strictEqual(money('$1,047'), '$1,047');
  assert.strictEqual(money(647), '$647');
  assert.throws(() => money('$582.30'), /whole dollars/);
  const config = { officePhone: '(828) 263-4804', senderEmail: 'office@x.com', company: { name: 'C', address: 'A', website: 'w' } };
  const base = { firstName: '', customerName: 'Pat Lee', closeDays: ['tomorrow', 'Thursday'], options: [{ name: 'One Time Service', price: '247', priceNote: 'One visit' }] };
  const vm1 = viewModel(base, config);
  assert.strictEqual(vm1.title, 'Your quote');
  assert.strictEqual(vm1.layout, 'single');
  assert.strictEqual(vm1.options[0].price, '$247');
  assert.strictEqual(vm1.closeDaysText, 'tomorrow or Thursday');
  assert.throws(() => viewModel({ ...base, discount: { percent: 10, reason: 'r' } }, config), /wasPrice/);
  const vm2 = viewModel({ ...base, discount: { percent: 10, reason: 'Seasonal discount' }, options: [{ name: 'One Time Service', price: '$222', wasPrice: '$247' }] }, config);
  assert.strictEqual(vm2.discountBadge, '10% off — Seasonal discount');
  assert.throws(() => viewModel({ ...base, options: [] }, config), /one or two options/);
});

test('render: each option gets the approved "first fee covers" lines from programs.json', () => {
  const config = { officePhone: '(828) 263-4804', senderEmail: 'office@x.com', company: { name: 'C', address: 'A', website: 'w' } };
  assert.strictEqual(programFor('HomeShield - Signature Pest Control').key, 'signature');
  assert.strictEqual(programFor('One Time Service').key, 'oneTime');
  assert.throws(() => programFor('Bed Bug Treatment'), /no program/);
  const sig = viewModel({ closeDays: ['tomorrow'], options: [
    { name: 'HomeShield - Signature Pest Control', price: '$347', priceNote: '12-month agreement' },
    { name: 'HomeShield - Signature Pest Control', price: '$397', priceNote: 'No annual commitment' },
  ] }, config);
  assert.strictEqual(sig.groups.length, 1, 'same program shares one covers box');
  assert.strictEqual(sig.groups[0].rows.length, 2);
  assert.ok(sig.groups[0].covers.some((l) => /30\+ pests/.test(l)));
  assert.strictEqual(sig.groups[0].monthlyLine, 'Then $59 a month, starting month 4');
  const crit = viewModel({ closeDays: ['tomorrow'], options: [
    { name: 'HomeShield - Critter Control', price: '$647', priceNote: '12-month agreement', exclusion: true, includes: ['Stations away from the dogs'] },
    { name: 'HomeShield - Critter Control', price: '$447', priceNote: '12-month agreement', exclusion: false },
  ] }, config);
  assert.strictEqual(crit.groups.length, 2, 'with and without exclusion are different boxes');
  assert.ok(crit.groups[0].covers.includes('Entry points sealed'));
  assert.ok(!crit.groups[1].covers.includes('Entry points sealed'));
  assert.deepStrictEqual(crit.options[0].pdfCovers.slice(-2), ['Stations away from the dogs', 'Then $49 a month, starting month 4']);
  const ots = viewModel({ closeDays: ['tomorrow'], options: [{ name: 'One Time Service', price: '$247', priceNote: 'One visit' }] }, config);
  assert.strictEqual(ots.groups[0].monthlyLine, null);
  const addOn = viewModel({ closeDays: ['tomorrow'], options: [{ name: 'HomeShield - Signature Pest Control', price: '$174', monthly: 44, priceNote: 'Added plan, 12-month agreement' }] }, config);
  assert.strictEqual(addOn.groups[0].monthlyLine, 'Then $44 a month, starting month 4');
  assert.throws(() => viewModel({ closeDays: ['tomorrow'], options: [{ name: 'One Time Service', price: '$247', priceNote: 'First 3 months included, then $49 a month. 12-month agreement.' }] }, config), /too long/);
});

test('email: card goes after the second paragraph, not counting a greeting line', () => {
  const blocks = emailBlocks('Hi Karen,\n\nThanks for calling.\n\nOptions here https://example.com/x.\n\nSteve\nCatchy Pest Solutions', true);
  assert.deepStrictEqual(blocks.map((b) => (b.card ? 'CARD' : b.html.slice(0, 8))), ['Hi Karen', 'Thanks f', 'Options ', 'CARD', 'Steve<br']);
  assert.match(blocks[2].html, /<a href="https:\/\/example.com\/x" style="color:#11960B;">/);
  const noGreeting = emailBlocks('Thanks for calling.\n\nOptions.\n\nSteve', true);
  assert.deepStrictEqual(noGreeting.map((b) => (b.card ? 'CARD' : 'p')), ['p', 'p', 'CARD', 'p']);
  assert.ok(!emailBlocks('One.\n\nTwo.', false).some((b) => b.card));
});

test('email MIME: inline images and attachment in the right parts', () => {
  const mime = buildMime({
    fromName: 'Steve at Catchy Pest Solutions', fromEmail: 'office@x.com', to: 'a@b.com', subject: 'Your quote — Karen',
    text: 'hi', html: '<p>hi</p>', inline: [{ cid: 'card', filename: 'c.jpg', mimeType: 'image/jpeg', data: Buffer.from('jpg') }],
    attachments: [{ filename: 'q.pdf', mimeType: 'application/pdf', data: Buffer.from('pdf') }],
  });
  assert.match(mime, /^From: Steve at Catchy Pest Solutions <office@x.com>\r\n/);
  assert.match(mime, /Subject: =\?UTF-8\?B\?/);
  assert.match(mime, /Content-ID: <card>\r\nContent-Disposition: inline/);
  assert.match(mime, /Content-Disposition: attachment; filename="q.pdf"/);
  assert.ok(mime.indexOf('multipart/alternative') < mime.indexOf('Content-ID: <card>'));
});

test('log entry: starts with the prefix and holds the exact message', () => {
  const plan = { signedAs: 'Steve', summary: 'Unbooked; price', pdfUrl: 'https://drive.google.com/file/d/x/view' };
  const live = logContent({ prefix: '[AI FOLLOW-UP]', kind: 'Text', plan, recipient: '(828) 555-0100', status: 'sent', sentAtMs: Date.now(), body: 'Hi Karen' });
  assert.match(live, /^\[AI FOLLOW-UP\] Text sent\n/);
  assert.match(live, /Signed as: Steve/);
  assert.match(live, /Message:\nHi Karen$/);
  const t = logContent({ prefix: TEST_PREFIX, kind: 'Email', plan, recipient: 'k@x.com', status: 'sent', sentAtMs: Date.now(), body: 'b', subject: 's' });
  assert.ok(t.startsWith(`${TEST_PREFIX} Email sent to the test inbox only`));
  const failed = logContent({ prefix: '[AI FOLLOW-UP]', kind: 'Text', plan, recipient: 'x', status: 'opted_out', sentAtMs: Date.now(), body: 'b' });
  assert.match(failed, /^\[AI FOLLOW-UP\] Text not sent \(opted_out\)/);
});

// The Apps Script relay, run against mocked Google services.
function loadRelay({ props, fetchResponses }) {
  const cache = new Map();
  const triggers = [];
  const fetched = [];
  const logs = [];
  const sandbox = {
    console: { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(`ERR ${m}`) },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => props[k] ?? null,
        setProperty: (k, v) => { props[k] = v; },
        deleteProperty: (k) => { delete props[k]; },
        getProperties: () => ({ ...props }),
      }),
    },
    CacheService: { getScriptCache: () => ({ get: (k) => cache.get(k) ?? null, put: (k, v) => cache.set(k, v), remove: (k) => cache.delete(k) }) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    UrlFetchApp: {
      fetch: (url, opts) => {
        fetched.push({ url, opts });
        const r = fetchResponses.shift() || { code: 200, body: '{"claude_code_session_url":"https://claude.ai/code/session_x"}' };
        if (r.throws) throw new Error(r.throws);
        return { getResponseCode: () => r.code, getContentText: () => r.body };
      },
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      Charset: { UTF_8: 'utf8' },
      computeDigest: (alg, text) => [...crypto.createHash('sha256').update(text).digest()],
      base64EncodeWebSafe: (bytes) => Buffer.from(bytes).toString('base64url'),
    },
    ContentService: { MimeType: { TEXT: 'text' }, createTextOutput: (t) => ({ text: t, setMimeType() { return this; } }) },
    ScriptApp: {
      newTrigger: (fn) => ({ timeBased: () => ({ after: () => ({ create: () => triggers.push(fn) }) }) }),
      getProjectTriggers: () => triggers.map((fn) => ({ getHandlerFunction: () => fn })),
      deleteTrigger: () => triggers.splice(0, 1),
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'relay', 'Code.gs'), 'utf8'), sandbox);
  return { sandbox, fetched, triggers, logs, props };
}

test('relay: wrong key is ignored, right key forwards the raw body once', () => {
  const r = loadRelay({ props: { RELAY_SECRET: 's3cret', ROUTINE_URL: 'https://api.anthropic.com/v1/claude_code/routines/trig_1/fire', ROUTINE_TOKEN: 'tok' }, fetchResponses: [] });
  const body = '{"event":"WHEVENT_CUSTOMER_CREATE","customerId":"19697"}';
  assert.strictEqual(r.sandbox.doPost({ parameter: { key: 'nope' }, postData: { contents: body } }).text, 'ok');
  assert.strictEqual(r.fetched.length, 0);
  assert.strictEqual(r.sandbox.doPost({ parameter: { key: 's3cret' }, postData: { contents: body } }).text, 'ok');
  assert.strictEqual(r.fetched.length, 1);
  const { url, opts } = r.fetched[0];
  assert.strictEqual(url, 'https://api.anthropic.com/v1/claude_code/routines/trig_1/fire');
  assert.strictEqual(opts.headers.Authorization, 'Bearer tok');
  assert.strictEqual(opts.headers['anthropic-version'], '2023-06-01');
  assert.deepStrictEqual(JSON.parse(opts.payload), { text: body });
  // Same customer again (a Briostack resend, even with a different body): skipped.
  r.sandbox.doPost({ parameter: { key: 's3cret' }, postData: { contents: body.replace('}', ',"attempt":2}') } });
  assert.strictEqual(r.fetched.length, 1);
});

test('relay: a 503 is queued and retried; a 401 is not retried and lets a resend through', () => {
  const r = loadRelay({ props: { RELAY_SECRET: 'k', ROUTINE_URL: 'u', ROUTINE_TOKEN: 't' }, fetchResponses: [{ code: 503, body: 'busy' }, { code: 200, body: '{}' }] });
  r.sandbox.doPost({ parameter: { key: 'k' }, postData: { contents: '{"customerId":"1"}' } });
  assert.deepStrictEqual(r.triggers, ['retryQueued']);
  r.sandbox.retryQueued();
  assert.strictEqual(r.fetched.length, 2);
  assert.ok(!Object.keys(r.props).some((k) => k.startsWith('QUEUED_')));

  const r2 = loadRelay({ props: { RELAY_SECRET: 'k', ROUTINE_URL: 'u', ROUTINE_TOKEN: 't' }, fetchResponses: [{ code: 401, body: 'bad token' }] });
  r2.sandbox.doPost({ parameter: { key: 'k' }, postData: { contents: '{"customerId":"2"}' } });
  assert.strictEqual(r2.triggers.length, 0);
  r2.sandbox.doPost({ parameter: { key: 'k' }, postData: { contents: '{"customerId":"2"}' } });
  assert.strictEqual(r2.fetched.length, 2);
});

test('log entries go under the Unknown contact method when the customer has one', async () => {
  const posted = [];
  const brio = {
    listCommunications: async () => [
      { contactMethods: [{ contactMethodId: '5', contactMethodType: 'TELECOM_NUMBER' }] },
      { contactMethods: [{ contactMethodId: '7', contactMethodType: 'UNKNOWN' }] },
    ],
    createCommunication: async (id, body) => {
      posted.push(body);
      return { communicationId: 'c1' };
    },
  };
  const unknownId = await findUnknownContactMethod(brio, '9');
  assert.strictEqual(unknownId, '7');
  await createLogEntry(brio, '9', { subject: 's', communicationTypeId: 'SMS' }, unknownId, '1');
  assert.deepStrictEqual(posted[0].contactMethods, [{ contactMethodId: '7' }]);

  // No Unknown method (most new customers): straight to the phone/email, no failed attempt first.
  assert.strictEqual(await findUnknownContactMethod({ listCommunications: async () => [] }, '9'), null);
  await createLogEntry(brio, '9', { subject: 's', communicationTypeId: 'SMS' }, null, '1');
  assert.strictEqual(posted.length, 2);
  assert.deepStrictEqual(posted[1].contactMethods, [{ contactMethodId: '1' }]);
});

test('log entry falls back to the phone/email when Briostack rejects Unknown', async () => {
  const posted = [];
  const brio = {
    createCommunication: async (id, body) => {
      posted.push(body);
      if (body.contactMethods[0].contactMethodId === '7') throw Object.assign(new Error('bad'), { status: 400 });
      return { communicationId: 'c2' };
    },
  };
  const entry = await createLogEntry(brio, '9', { subject: 's', communicationTypeId: 'SMS' }, '7', '1');
  assert.strictEqual(entry.communicationId, 'c2');
  assert.deepStrictEqual(posted[1].contactMethods, [{ contactMethodId: '1' }]);
});

test('technician names: only roster names, spelled the roster way', () => {
  const { technicianNameProblems, checkTechnicianNames } = require('../send');
  const roster = ['Aaron', 'Sidney', 'Steve', 'Max', 'Dustin', 'Joey'];
  // The Justin/Dustin slip, and Sydney for Sidney.
  assert.deepStrictEqual(technicianNameProblems('Our technician Justin will be there tomorrow.', roster), [{ name: 'Justin', suggestion: 'Dustin' }]);
  assert.deepStrictEqual(technicianNameProblems('Sydney will be your tech.', roster), [{ name: 'Sydney', suggestion: 'Sidney' }]);
  assert.deepStrictEqual(technicianNameProblems('Your technician, Bartholomew, will text you.', roster), [{ name: 'Bartholomew', suggestion: null }]);
  assert.deepStrictEqual(technicianNameProblems("Tech named Kevin's on the way", roster), [{ name: 'Kevin', suggestion: null }]);
  // Roster names, the customer's name, days and plain "the tech" are fine.
  for (const ok of [
    'Hi Arlene, it\'s Shelley from Catchy Pest. Dustin will be your technician tomorrow.',
    'Our tech, Sidney, will text you ahead of time.',
    'Hi Arlene, the tech will text you ahead of time.',
    "I've actually got a tech just down the road from you Thursday and Friday.",
    "I've got a tech Thursday and Friday in your area.",
    'Thanks, Karen. Your tech will text you.',
  ]) assert.deepStrictEqual(technicianNameProblems(ok, roster), [], ok);
  assert.throws(() => checkTechnicianNames([['text.body', 'ok'], ['email.bodyText', 'Our tech Justin will be out Thursday.']], roster), /email\.bodyText.*"Justin" \(did the call mean Dustin\?\)/);
  // The shipped config has the roster.
  assert.deepStrictEqual(require('../config.json').technicians, roster);
});

test('send: names the ATS Texting contact after the text, skips it on preview, and a failure never touches the text', async () => {
  const os = require('node:os');
  const { run } = require('../send');
  const config = { ...JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-contact-'));
  const planFile = path.join(dir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify({
    customerId: '19949',
    signedAs: 'Shelley',
    booked: false,
    text: { to: '+18285550100', body: 'Hi Karen, it\'s Shelley from Catchy Pest.', mediaUrl: null, sendAt: null },
    email: null,
    summary: 'note',
    pdfUrl: null,
  }));
  const customer = { customerId: '19949', firstName: 'Karen ', lastName: 'Smith', primaryPhone: { number: '+18285550100', contactMethodId: '5' } };
  const logged = [];
  const brio = () => ({
    getCustomer: async () => customer,
    listCommunications: async () => [],
    createCommunication: async (id, body) => {
      logged.push(body);
      return { communicationId: 'c1' };
    },
  });
  const texts = [];
  const sendText = async (t) => {
    texts.push(t);
    return 'sent';
  };
  const contacts = { found: [], created: [], updated: [] };
  const client = {
    findExisting: async (phones) => {
      contacts.found.push(...phones);
      return {};
    },
    create: async (phone, fields) => contacts.created.push({ phone, fields }),
    update: async (id, fields) => contacts.updated.push({ id, fields }),
  };

  // Created, in test mode too: the name is internal.
  const created = await run(['--plan', planFile], { config: { ...config, testMode: true }, createBriostack: brio, sendText, contactsClient: () => client });
  assert.strictEqual(created.text, 'sent');
  assert.strictEqual(created.contact, 'created');
  assert.strictEqual(created.log, 'logged');
  assert.deepStrictEqual(contacts.created, [{ phone: '8285550100', fields: { full_name: 'Karen Smith #19949' } }]);

  // --preview sends and writes nothing: no text, no contact lookup, no log.
  const before = { texts: texts.length, found: contacts.found.length, logged: logged.length };
  const preview = await run(['--plan', planFile, '--preview'], { config: { ...config, testMode: true }, createBriostack: brio, sendText, contactsClient: () => client });
  assert.strictEqual(preview.contact, 'skipped (preview)');
  assert.deepStrictEqual({ texts: texts.length, found: contacts.found.length, logged: logged.length }, before);

  // --no-log: no Briostack record, so no contact either.
  const noLog = await run(['--plan', planFile, '--no-log'], { config: { ...config, testMode: true }, createBriostack: brio, sendText, contactsClient: () => client });
  assert.strictEqual(noLog.contact, 'skipped (--no-log)');
  assert.strictEqual(contacts.found.length, before.found);

  // Textable contacts failing (or no credentials) leaves the text and log alone.
  const broken = { findExisting: async () => { throw new Error('Textable POST contacts -> 500 boom'); } };
  const failed = await run(['--plan', planFile], { config: { ...config, testMode: false }, createBriostack: brio, sendText, contactsClient: () => broken });
  assert.strictEqual(failed.text, 'sent');
  assert.strictEqual(failed.log, 'logged');
  assert.match(failed.contact, /^failed: Textable POST contacts -> 500 boom/);
  const noCreds = await run(['--plan', planFile], { config: { ...config, testMode: false }, createBriostack: brio, sendText, contactsClient: () => { throw new Error('no Textable credentials'); } });
  assert.strictEqual(noCreds.text, 'sent');
  assert.strictEqual(noCreds.contact, 'failed: no Textable credentials');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('key terms: fixed lines, only for the options they apply to, with the monthly charge', () => {
  const { keyTerms } = require('../render');
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  const sample = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'sample-quote.json'), 'utf8'));
  // Critter (12-month) vs. One Time: plan terms are labelled Option A.
  const vm = viewModel(sample, cfg);
  assert.deepStrictEqual(vm.keyTerms.slice(0, 3), [
    'Option A: After the first 3 months, service continues at $49 a month until you cancel.',
    'Option A: 12-month agreement: cancelling early has a $50 fee, plus any charges due in the next 30 days.',
    "Option A: Cancelling ongoing service takes 30 days' notice; charges due in those 30 days still apply.",
  ]);
  assert.match(vm.keyTerms[3], /^Cancel or reschedule a visit .* 828-826-2348, or there's a \$75 fee\.$/);
  assert.match(vm.keyTerms[4], /^No cancellation fees/);
  assert.match(vm.fullTerms, /https:\/\/catchypestsolutions\.com\/terms-and-conditions\//);
  // No annual commitment: no early cancellation line, no prefix with one option.
  const noCommit = keyTerms([{ label: 'Your service', monthly: '$59', term: 'No annual commitment' }]);
  assert.strictEqual(noCommit.length, 4);
  assert.strictEqual(noCommit[0], 'After the first 3 months, service continues at $59 a month until you cancel.');
  assert.ok(!noCommit.some((t) => /\$50/.test(t)));
  // One Time Service only: just the visit rules.
  assert.strictEqual(keyTerms([{ label: 'Your option', monthly: null, term: 'One visit' }]).length, 2);
});

test('booked Service Summary: one option, no discount, first service day, confirmed-by-phone line', () => {
  const { serviceDay } = require('../render');
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  const booked = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'sample-booked.json'), 'utf8'));
  const vm = viewModel(booked, cfg);
  assert.strictEqual(vm.booked, true);
  assert.strictEqual(vm.docTitle, 'Service Summary');
  assert.strictEqual(vm.options[0].label, 'Your service');
  assert.strictEqual(vm.firstService, 'Thursday, December 3, arriving 8–10 AM');
  assert.strictEqual(vm.confirmation, 'Confirmed by phone with Shelley on December 1, 2026 at 9:14 AM.');
  assert.ok(vm.keyTerms.some((t) => /12-month agreement/.test(t)));
  // Without confirmedAt (booked by text, or a vague yes) there's no confirmation line.
  assert.strictEqual(viewModel({ ...booked, confirmedAt: undefined }, cfg).confirmation, null);
  assert.strictEqual(serviceDay(null), null);
  assert.throws(() => viewModel({ ...booked, discount: { percent: 10, reason: 'x' }, options: [{ ...booked.options[0], wasPrice: '$397' }] }, cfg), /no discount/);
  assert.throws(() => viewModel({ ...booked, options: [booked.options[0], booked.options[0]] }, cfg), /exactly one option/);
  // The rendered template says Service Summary and carries the terms.
  const html = renderString(fs.readFileSync(path.join(__dirname, '..', 'templates', 'quote.html'), 'utf8'), [vm]);
  assert.match(html, /Service Summary/);
  assert.match(html, /Confirmed by phone with Shelley/);
  assert.match(html, /Key terms/);
  assert.doesNotMatch(html, /Reply to our text with the day/);
});

test('send: the PDF goes on the Briostack Documents tab under the right name, never in test mode', async () => {
  const os = require('node:os');
  const { run, pdfNames } = require('../send');
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-doc-'));
  const pdfPath = path.join(dir, 'quote.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.4 test');
  const planFile = path.join(dir, 'plan.json');
  // Booked, no email on the record: the text carries the link, pdfPath feeds the Documents tab.
  fs.writeFileSync(planFile, JSON.stringify({
    customerId: '19949', signedAs: 'Shelley', booked: true,
    text: { to: '+18285550100', body: 'Hi Tom, you are all set for Thursday.', mediaUrl: null, sendAt: null },
    email: null, summary: 'booked', pdfUrl: 'https://drive.google.com/file/d/x/view', pdfPath,
  }));
  const docs = [];
  let failDocs = false;
  const brio = () => ({
    getCustomer: async () => ({ customerId: '19949', firstName: 'Tom', lastName: 'Sample', primaryPhone: { number: '+18285550100', contactMethodId: '5' } }),
    listCommunications: async () => [],
    createCommunication: async () => ({ communicationId: 'c1' }),
    uploadCustomerDocument: async (id, doc) => {
      if (failDocs) throw new Error('Briostack POST customers/19949/documents -> 500 boom');
      docs.push({ id, ...doc });
      return {};
    },
  });
  const deps = (testMode) => ({ config: { ...config, testMode }, createBriostack: brio, sendText: async () => 'sent', contactsClient: () => ({ findExisting: async () => ({ 8285550100: { id: 1, full_name: 'Tom Sample #19949' } }) }) });

  const live = await run(['--plan', planFile], deps(false));
  assert.strictEqual(live.document, 'uploaded');
  assert.strictEqual(live.contact, 'unchanged');
  assert.strictEqual(docs.length, 1);
  assert.match(docs[0].name, /^Catchy Pest Solutions - Service Summary \d{4}-\d{2}-\d{2}\.pdf$/);
  assert.strictEqual(docs[0].filename, 'Catchy Pest Solutions - Service Summary.pdf');
  assert.strictEqual(String(docs[0].data), '%PDF-1.4 test');

  const testRun = await run(['--plan', planFile], deps(true));
  assert.strictEqual(testRun.document, 'skipped (test mode)');
  assert.strictEqual(docs.length, 1);

  failDocs = true;
  const failed = await run(['--plan', planFile], deps(false));
  assert.strictEqual(failed.text, 'sent');
  assert.strictEqual(failed.log, 'logged');
  assert.match(failed.document, /^failed: .*500 boom/);

  assert.strictEqual(pdfNames({ booked: false }, Date.now()).filename, 'Catchy Pest Solutions - Your Quote.pdf');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('booked: "collect signature on next appointment" on live booked services only, never failing the send', async () => {
  const { requestSignature } = require('../send');
  const quotes = ['Leads Marketing', 'Quote - Signature Pest'];
  const patched = [];
  const brio = {
    getServices: async () => [
      { serviceId: '1', serviceCategoryName: 'HomeShield - Signature Pest Control ', statusId: 'CSC_ACTIVE' },
      { serviceId: '2', serviceCategoryName: 'Quote - Signature Pest', statusId: 'CSC_PENDING' },
      { serviceId: '3', serviceCategoryName: 'HomeShield - Critter Control', statusId: 'CSC_SCRATCH' },
      { serviceId: '4', serviceCategoryName: 'Carolina TermiteShield', statusId: 'CSC_ACTIVE' },
    ],
    getService: async (id, sid) => ({ serviceId: sid, collectSignatureOnNextAppointment: sid === '4' }),
    updateService: async (id, sid, body) => patched.push({ id, sid, body }),
  };
  assert.strictEqual(await requestSignature(brio, '9', quotes), 'set (1 service)');
  assert.deepStrictEqual(patched, [{ id: '9', sid: '1', body: { collectSignatureOnNextAppointment: true } }]);
  assert.strictEqual(await requestSignature({ ...brio, getService: async () => ({ collectSignatureOnNextAppointment: true }) }, '9', quotes), 'already set');
  // An existing customer's new service: only the plan's services, never their older plans.
  patched.length = 0;
  assert.strictEqual(await requestSignature({ ...brio, getService: async (id, sid) => ({ serviceId: sid }) }, '9', quotes, ['4']), 'set (1 service)');
  assert.deepStrictEqual(patched.map((x) => x.sid), ['4']);
  assert.strictEqual(await requestSignature({ getServices: async () => [{ serviceId: '2', serviceCategoryName: 'Quote - Signature Pest', statusId: 'CSC_PENDING' }] }, '9', quotes), 'skipped (no booked service)');
  assert.match(await requestSignature({ getServices: async () => { throw new Error('Briostack GET -> 500'); } }, '9', quotes), /^failed: Briostack GET -> 500/);

  // Through send.js: booked live sets it, test mode and unbooked plans don't touch it, a failure leaves the text alone.
  const os = require('node:os');
  const { run } = require('../send');
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-sig-'));
  const planFile = path.join(dir, 'plan.json');
  const plan = (booked) => fs.writeFileSync(planFile, JSON.stringify({
    customerId: '9', signedAs: 'Shelley', booked,
    text: { to: '+18285550100', body: 'Hi Tom, you are all set for Thursday.', mediaUrl: null, sendAt: null },
    email: null, summary: 's', pdfUrl: null,
  }));
  let calls = 0;
  const fakeBrio = (broken) => () => ({
    getCustomer: async () => ({ customerId: '9', firstName: 'Tom', lastName: 'Sample', primaryPhone: { number: '+18285550100', contactMethodId: '5' } }),
    listCommunications: async () => [],
    createCommunication: async () => ({ communicationId: 'c1' }),
    getServices: async () => {
      calls++;
      if (broken) throw new Error('boom');
      return brio.getServices();
    },
    getService: brio.getService,
    updateService: async () => {},
  });
  const deps = (testMode, broken = false) => ({ config: { ...config, testMode }, createBriostack: fakeBrio(broken), sendText: async () => 'sent', contactsClient: () => ({ findExisting: async () => ({}), create: async () => {} }) });
  plan(true);
  assert.strictEqual((await run(['--plan', planFile], deps(false))).signature, 'set (1 service)');
  assert.strictEqual((await run(['--plan', planFile], deps(true))).signature, 'skipped (test mode)');
  const broken = await run(['--plan', planFile], deps(false, true));
  assert.strictEqual(broken.text, 'sent');
  assert.match(broken.signature, /^failed: boom/);
  plan(false);
  const before = calls;
  assert.strictEqual((await run(['--plan', planFile], deps(false))).signature, 'skipped (not booked)');
  assert.strictEqual(calls, before);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('skipped category: Remediation & Specialty Services gets no follow-up, by ID or name (Daniel, Dec 8)', () => {
  const skip = require('../config.json').skipCategories;
  const payload = (r) => JSON.stringify({ resource: { customerId: '20002', serviceId: '22100', ...r }, event: 'WHEVENT_SERVICE_CREATE' });
  assert.strictEqual(lead.skippedCategory(payload({ serviceCategoryId: '12509', serviceCategoryName: 'Remediation & Specialty Services ' }), skip), 'Remediation & Specialty Services');
  assert.ok(lead.skippedCategory(payload({ serviceCategoryId: 12509 }), skip));
  assert.ok(lead.skippedCategory({ serviceCategoryName: 'Remediation and Specialty  Services' }, skip));
  assert.strictEqual(lead.skippedCategory(payload({ serviceCategoryId: '12508', serviceCategoryName: 'Quote - TermiteShield ' }), skip), null);
  assert.strictEqual(lead.skippedCategory(JSON.stringify({ resource: { customerId: '19999' }, event: 'WHEVENT_CUSTOMER_CREATE' }), skip), null);
  assert.strictEqual(lead.skippedCategory(payload({ serviceCategoryId: '12509' }), []), null);
});

test('written conversation: customer and office texted or emailed (Dec 16)', () => {
  const config = { staff: { 101: { name: 'Daniel' }, 102: { name: 'Shelley' }, 103: { name: 'Steve' } } };
  const customer = { at: 2000, inbound: true, type: 'text', text: 'Yes, add the mole plan' };
  const shelley = { at: 1000, inbound: false, by: 'Shelley', type: 'text', text: 'Want me to add moles?' };
  // Both sides wrote: Shelley signs.
  const w = lead.writtenConversation([shelley, customer], config);
  assert.strictEqual(w.channel, 'text');
  assert.strictEqual(w.staff, 'Shelley');
  assert.deepStrictEqual(lead.pickSigner({ written: w, calls: [], createdBy: { person: true, name: 'Steve' } }, config), { name: 'Shelley', reason: 'texted with them' });
  // A main call still wins.
  assert.deepStrictEqual(lead.pickSigner({ main: { direction: 'inbound' }, mainStaff: 'Steve', written: w }, config).name, 'Steve');
  // Only one side, a tech's text, or an office note: no conversation.
  assert.strictEqual(lead.writtenConversation([customer], config), null);
  assert.strictEqual(lead.writtenConversation([{ ...shelley, type: 'note' }, customer], config), null);
  assert.strictEqual(lead.writtenConversation([{ ...shelley, by: 'system' }, customer], config), null);
  const tech = lead.writtenConversation([{ ...shelley, by: 'Aaron' }, customer], config);
  assert.strictEqual(tech.staff, null);
  // Briostack usernames and email From names map to office first names.
  assert.strictEqual(lead.officeStaffFromLabel('DanielWilde', config), 'Daniel');
  assert.strictEqual(lead.officeStaffFromLabel('Steve at Catchy Pest Solutions', config), 'Steve');
  assert.strictEqual(lead.officeStaffFromLabel('Catchy Pest Solutions', config), null);
  // An office@ email signed in the body; text + email channel.
  const email = { at: 3000, inbound: false, by: 'Catchy Pest Solutions', type: 'email', text: 'Hi Tom,\nAll set.\nThanks,\nSteve\nCatchy Pest Solutions' };
  const both = lead.writtenConversation([shelley, customer, email], config);
  assert.strictEqual(both.channel, 'text and email');
  assert.strictEqual(both.staff, 'Steve');
});

test('office@ emails: direction, sender and quoted reply stripped', () => {
  const { parseThreadEmail, emailQuery } = require('../lib/emailThread');
  const inbound = parseThreadEmail(
    { from: 'Tom Smith <Tom@Example.com>', subject: 'Re: Termites', text: 'Yes please add it.\n\nOn Mon, Dec 14, 2026 at 9:00 AM Catchy <office@x.com> wrote:\n> Want TermiteShield?', internalDate: '1797000000000' },
    'tom@example.com',
  );
  assert.deepStrictEqual(inbound, { at: 1797000000000, inbound: true, by: 'customer', type: 'email', subject: 'Re: Termites', text: 'Yes please add it.', source: 'gmail' });
  const out = parseThreadEmail({ from: '"Shelley at Catchy Pest Solutions" <office@x.com>', subject: 'Termites', html: '<p>Hi Tom</p>', internalDate: '1' }, 'tom@example.com');
  assert.strictEqual(out.inbound, false);
  assert.strictEqual(out.by, 'Shelley at Catchy Pest Solutions');
  assert.strictEqual(out.text, 'Hi Tom');
  assert.match(emailQuery(' Tom@Example.com ', 1797000000000), /^\{from:tom@example\.com to:tom@example\.com cc:tom@example\.com\} after:1797000000 -in:spam/);
});

test('history: office@ emails are labeled as email', () => {
  const text = lead.historyText({ calls: [], transcripts: new Map(), notes: [{ at: 1, inbound: true, type: 'email', subject: 'Re: moles', text: 'Yes', source: 'gmail' }] }, { staff: {} });
  assert.match(text, /email from the customer \(office@ email\)/);
});
