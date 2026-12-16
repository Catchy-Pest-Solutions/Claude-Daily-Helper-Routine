// Remediation & Specialty Services visits (Daniel, Dec 8, 2026;
// config.remediation). Findings with a remediation scope book one
// "Inspection & Quote" visit per home instead of an office task:
//   encapsulation  moisture over 20%, fungi/mold (standing water until Dec 9; an
//                  "upsell" decision: nothing goes to the customer)
//   exclusion      droppings (on a Critter Control quote that went out;
//                  the quote itself only covers trapping, sealing up the
//                  whole home is this separate job)
//   bat            bats (an "upsell" decision, Dec 17: the rep quotes Bat
//                  Remediation on site in the remediation quote app; this
//                  routine never prices bats)
// The visit is a service in category 12509 ($0) whose initial and regular
// instructions say why it was made and what to quote, plus one appointment
// (type 13028) with no technician, two business days after the tech's visit:
// the office drags open appointments onto the right tech's schedule (Daniel,
// Dec 15: unassigned, not Daniel W). Briostack's instructions hold at most
// 255 characters (API spec; a longer PATCH is a 400, Dec 15), so the service
// gets shortInstructions; the full text is in the run's output and DMs.
//
// Briostack API, tested on the test customer #19696 (Dec 8, 2026):
// - POST customers/{id}/services: serviceCategoryId, serviceContract
//   {contractType CONTRACT_NUM, contractLength 1}, serviceSchedule
//   {recurrence ONETIME, customSequenceType NONE}, preferredTechnicianId,
//   serviceAddress {address, city, stateOrProvince, countryCode,
//   postalCode} (all five required; contactMethodId is read-only),
//   initialServiceInstructions, regularServiceInstructions. The amounts
//   are read-only: 12509's appointment types are all $0, so the service
//   comes back CSC_PENDING with a $0 contract. No appointment is made.
// - POST customers/{id}/services/{sid}/appointments: customerId, serviceId,
//   serviceCategoryId, appointmentTypeId, appointmentName (required),
//   appointmentDate, primaryTechnicianId, duration. Comes back
//   SVC_TICK_ACTIVE ("Open") with no arrival window.
// - Services can't be deleted through the API (PATCH only).
// - GET customers/{id}/services (the list) has createdDate but no
//   serviceAddress; GET customers/{id}/services/{sid} has the address.
const cal = require('../../src/callReview/calendar');
const pricing = require('./pricing');

const allFindings = (d) => [...new Set([...(d.findings || []), ...(d.alsoPosts || []).flatMap((a) => a.findings || [])])];

// The remediation scopes a decision books: an encapsulation or bat upsell,
// or a Critter Control quote that went out with droppings.
function scopesOf(decision, config) {
  if (!config.remediation) return [];
  const booking = decision.action === 'upsell' || decision.action === 'quote';
  if (!booking) return [];
  const scopes = new Set();
  for (const k of allFindings(decision)) {
    const f = config.findings.find((x) => x.key === k);
    if (f?.remediation && !f.retired && config.remediation.scopes[f.remediation]) scopes.add(f.remediation);
  }
  return [...scopes];
}

// Two business days after the tech's visit, but never before the next
// business day (a Monday run catching up on Saturday's posts). Before
// remediation starts (config.remediation.bookFrom, Daniel Dec 16: the first
// week of January 2027) the visit goes on one of the first five business
// days from bookFrom instead, spread by customer ID so they don't all land
// on one day.
function visitDate(foundDate, today, config, customerId) {
  let d = foundDate || today;
  for (let n = 0; n < (config.remediation.businessDays ?? 2); ) {
    d = cal.addDays(d, 1);
    if (cal.isBusinessDay(d)) n++;
  }
  d = d > today ? d : cal.nextBusinessDay(today);
  const from = config.remediation.bookFrom;
  if (!from || d >= from) return d;
  const days = [cal.isBusinessDay(from) ? from : cal.nextBusinessDay(from)];
  while (days.length < 5) days.push(cal.nextBusinessDay(days[days.length - 1]));
  return days[(Number(String(customerId || '').replace(/\D/g, '')) || 0) % days.length];
}

const label = (k, config) => config.findings.find((f) => f.key === k)?.sheetLabel || k;

// The service's instructions (initial and regular): why the visit was made
// and what to quote. items: [{ decision, post, scopes, quote?, links? }] for
// one home (links: the Slack posts, merged ones included).
function instructions(items, config, { today }) {
  const r = config.remediation;
  const first = items[0].post;
  const scopes = [...new Set(items.flatMap((it) => it.scopes))];
  const lines = [
    `INSPECTION & QUOTE: booked by the inspection findings routine on ${today}.`,
    '',
    'WHY:',
  ];
  for (const it of items) {
    const p = it.post;
    const who = p.tech?.fullName || p.tech?.name || 'The technician';
    const when = p.visit?.date || p.postDate;
    const keys = allFindings(it.decision).filter((k) => config.findings.find((f) => f.key === k)?.remediation);
    lines.push(`${who} found ${keys.map((k) => label(k, config).toLowerCase()).join(', ')} on ${when}${p.visit?.categoryName ? ` (${String(p.visit.categoryName).trim()} visit)` : ''}.`);
    for (const f of it.decision.found || []) lines.push(`- ${String(f).trim()}`);
    if (it.quote) lines.push(`The customer was already sent a ${it.quote} quote. This visit is only for what's below.`);
    const links = (it.links || [p.link]).filter(Boolean);
    if (links.length) lines.push(`Photos: ${links.join(' ')}`);
  }
  lines.push('', `TECHNICIAN: ${r.techNote}`, '', 'QUOTE:');
  scopes.forEach((s, i) => lines.push(`${i + 1}. ${r.scopes[s].quote}`));
  lines.push('', `OFFICE: ${r.officeNote}`);
  if (first.customerNotes) lines.push('', `Customer notes: ${first.customerNotes}`);
  return lines.join('\n');
}

// What fits in the service's instructions (255 characters).
const MAX_INSTRUCTIONS = 255;
function shortInstructions(items, config, { today }) {
  const r = config.remediation;
  const p = items[0].post;
  const who = p.tech?.fullName || p.tech?.name || 'A technician';
  const keys = [...new Set(items.flatMap((it) => allFindings(it.decision).filter((k) => config.findings.find((f) => f.key === k)?.remediation)))];
  const scopes = [...new Set(items.flatMap((it) => it.scopes))].map((s) => r.scopes[s].name.toLowerCase());
  const link = (items[0].links || [p.link]).filter(Boolean)[0];
  const text = `INSPECTION & QUOTE (booked ${today}): ${who} found ${keys.map((k) => label(k, config).toLowerCase()).join(', ')} on ${p.visit?.date || p.postDate}. Quote: ${scopes.join(' + ')}.${link ? ` Photos: ${link}` : ''}`;
  return text.length <= MAX_INSTRUCTIONS ? text : `${text.slice(0, MAX_INSTRUCTIONS - 3).trimEnd()}...`;
}

// A 12509 service for this home created within repeatDays (any status):
// the home already has (or had) a remediation visit, so no new one.
async function existingVisit(brio, customerId, address, today, config) {
  const r = config.remediation;
  const since = cal.addDays(today, -(r.repeatDays ?? 180));
  const services = (await brio.getServices(customerId)).filter((s) => String(s.serviceCategoryId || '').trim() === r.categoryId && String(s.createdDate || '').slice(0, 10) >= since);
  for (const s of services) {
    const full = await brio.getService(customerId, s.serviceId);
    if (pricing.sameProperty(full?.serviceAddress || null, address)) return { serviceId: String(s.serviceId), created: String(s.createdDate).slice(0, 10), statusId: s.statusId };
  }
  return null;
}

// The two POST bodies for one home.
function payloads({ customerId, address, date, text }, config) {
  const r = config.remediation;
  const service = {
    customerId: String(customerId),
    serviceCategoryId: r.categoryId,
    serviceContract: { contractType: 'CONTRACT_NUM', contractLength: 1 },
    serviceSchedule: { recurrence: 'ONETIME', customSequenceType: 'NONE' },
    ...(r.technician?.employeeId ? { preferredTechnicianId: r.technician.employeeId } : {}),
    serviceAddress: { address: address.address, ...(address.address2 ? { address2: address.address2 } : {}), city: address.city, stateOrProvince: address.stateOrProvince, countryCode: address.countryCode || 'USA', postalCode: address.postalCode },
    initialServiceInstructions: text,
    regularServiceInstructions: text,
  };
  const appointment = {
    customerId: String(customerId),
    serviceCategoryId: r.categoryId,
    appointmentTypeId: r.appointmentTypeId,
    appointmentName: r.appointmentName,
    appointmentDate: date,
    ...(r.technician?.employeeId ? { primaryTechnicianId: r.technician.employeeId } : {}),
    duration: r.duration ?? 60,
  };
  return { service, appointment };
}

// Books the visit: checks for an existing one first (also makes a re-run
// safe), then creates the service and its appointment. Returns
// { status: 'booked' | 'exists' | 'failed', ... }.
async function book(brio, { customerId, address, date, text, today }, config) {
  const missing = ['address', 'city', 'stateOrProvince', 'postalCode'].filter((k) => !address?.[k]);
  if (missing.length) return { status: 'failed', error: `visit address is missing ${missing.join(', ')}` };
  const prior = await existingVisit(brio, customerId, address, today, config);
  if (prior) return { status: 'exists', ...prior };
  const { service, appointment } = payloads({ customerId, address, date, text }, config);
  const svc = await brio.createService(customerId, service);
  const serviceId = String(svc?.serviceId || '');
  if (!serviceId) return { status: 'failed', error: `no serviceId back from Briostack: ${JSON.stringify(svc).slice(0, 120)}` };
  try {
    const appt = await brio.createServiceAppointment(customerId, serviceId, { ...appointment, serviceId });
    return { status: 'booked', serviceId, appointmentId: String(appt?.appointmentId || ''), date };
  } catch (err) {
    return { status: 'failed', serviceId, error: `service ${serviceId} made, appointment failed: ${err.message}` };
  }
}

module.exports = { scopesOf, visitDate, instructions, shortInstructions, MAX_INSTRUCTIONS, existingVisit, payloads, book, allFindings };
