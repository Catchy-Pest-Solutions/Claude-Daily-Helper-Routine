#!/usr/bin/env node
// Critter Control trapping check for the new-customer follow-up. Read-only.
// send.js runs it at the end of every send (its "trapping" output); this
// script runs it on its own for one customer:
//
//   node trapping.js --customer <Briostack ID>
//
// Daniel, Dec 1: every booked HomeShield - Critter Control gets 7 days of
// trapping to start, as a separate "Wildlife / Rodent Trapping Service",
// with the first trapping visit on the same day as the Critter Control
// initial. Prints one JSON line:
//   {"status", "customer", "critter", "trapping", "rep", "message"}
// status: ok | no critter | missing | no visits | wrong date | error: ...
// For missing / no visits / wrong date, `rep` is who to DM on Slack (the
// Critter Control service's primary sales rep; Daniel when it has none or
// the rep has no Slack ID; Daniel in test mode) and `message` is the exact
// text to send.
require('./lib/proxy');
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, parseArgs } = require('./lib/env');
const { createBriostack } = require('./lib/briostack');

const DEAD = new Set(['CSC_SCRATCH', 'CSC_CANCELLED', 'CSC_CANCELED']);
const clean = (v) => String(v ?? '').trim();
const isCritter = (s) => /critter control/i.test(clean(s.serviceCategoryName)) && !/^quote/i.test(clean(s.serviceCategoryName));
const isTrapping = (s) => /trapping/i.test(clean(s.serviceCategoryName)) && !/^quote/i.test(clean(s.serviceCategoryName));
const live = (s) => !DEAD.has(s.statusId) && !s.cancelDate;

// Briostack employee ID -> { first, slack } from payroll/config.json (the
// one place that maps office reps and techs to Slack).
function staffDirectory(file = path.join(__dirname, '..', 'payroll', 'config.json')) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Object.fromEntries([...(c.officeReps || []), ...(c.techs || [])].map((p) => [String(p.id), { first: p.first, slack: p.slack }]));
  } catch {
    return {};
  }
}

// "2026-12-03" -> "Thursday, Dec 3"
function day(ymd) {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' });
}

// Visit dates for a set of services: not cancelled, not quote placeholders.
function visitDates(appointments, serviceIds) {
  const ids = new Set(serviceIds.map(String));
  return appointments
    .filter((a) => ids.has(String(a.serviceId)) && a.statusId !== 'SVC_TICK_CANCELLED' && clean(a.appointmentTypeName).toLowerCase() !== 'place holder' && a.appointmentDate)
    .map((a) => String(a.appointmentDate).slice(0, 10))
    .sort();
}

// The check itself (pure, for tests).
function checkTrapping({ customer, services, appointments, staff = {}, danielSlack, testMode = false }) {
  const name = [clean(customer.firstName), clean(customer.lastName)].filter(Boolean).join(' ') || `customer ${customer.customerId}`;
  const out = { status: 'no critter', customer: { id: String(customer.customerId), name } };
  const critters = services.filter((s) => live(s) && isCritter(s));
  if (!critters.length) return out;
  const critter = critters[0];
  const initial = visitDates(appointments, [critter.serviceId])[0] || null;
  const traps = services.filter((s) => live(s) && isTrapping(s));
  const trapVisits = visitDates(appointments, traps.map((s) => s.serviceId));
  out.critter = { serviceId: String(critter.serviceId), service: clean(critter.serviceCategoryName), initialDate: initial };
  out.trapping = traps.length ? { serviceId: String(traps[0].serviceId), service: clean(traps[0].serviceCategoryName), firstDate: trapVisits[0] || null, visits: trapVisits.length } : null;

  if (!traps.length) out.status = 'missing';
  else if (!trapVisits.length) out.status = 'no visits';
  else if (initial && trapVisits[0] !== initial) out.status = 'wrong date';
  else {
    out.status = 'ok';
    return out;
  }

  // Who to tell: the Critter Control service's primary sales rep.
  const repId = clean(critter.primarySalesRepId);
  const person = repId ? staff[repId] : null;
  const toRep = Boolean(person?.slack) && !testMode;
  out.rep = toRep
    ? { name: person.first, slackId: person.slack, employeeId: repId, reason: 'primary sales rep on the Critter Control service' }
    : { name: 'Daniel', slackId: danielSlack, employeeId: null, reason: testMode ? 'test mode' : repId ? `sales rep ${repId} has no Slack ID in payroll/config.json` : 'no primary sales rep on the Critter Control service' };

  const when = initial ? ` (initial ${day(initial)})` : '';
  const rule = 'Every Critter Control gets 7 days of trapping to start, with the first trapping visit on the same day as the Critter Control initial.';
  const ask = {
    missing: `has ${out.critter.service} booked${when} but no Wildlife / Rodent Trapping Service. ${rule} Can you add it?`,
    'no visits': `has ${out.critter.service} booked${when} and a ${out.trapping?.service} with no visits scheduled. ${rule} Can you schedule them?`,
    'wrong date': `has ${out.critter.service} booked${when}, but the first trapping visit is ${out.trapping?.firstDate ? day(out.trapping.firstDate) : 'not set'}. ${rule} Can you move it?`,
  }[out.status];
  const forWhom = repId && person?.slack ? ` (would go to ${person.first})` : '';
  const why = !toRep && !testMode ? ` (It came to you because ${repId ? `the sales rep on the service, Briostack employee ${repId}, has no Slack ID in payroll/config.json` : 'the Critter Control service has no sales rep'}.)` : '';
  out.message = `${testMode ? `TEST${forWhom}: ` : ''}Hi ${toRep ? person.first : 'Daniel'}, ${name} (Briostack ${out.customer.id}) ${ask}${why}`;
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['customer'] });
  if (!args.customer) throw new Error('usage: trapping.js --customer <Briostack ID>');
  const config = loadConfig();
  const brio = createBriostack();
  const customer = await brio.getCustomer(args.customer);
  const services = await brio.getServices(args.customer);
  const hasCritter = services.some((s) => live(s) && isCritter(s));
  const appointments = hasCritter ? await brio.getAppointments(args.customer) : [];
  const result = checkTrapping({ customer, services, appointments, staff: staffDirectory(), danielSlack: config.danielSlackUserId, testMode: config.testMode !== false });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (require.main === module) {
  main().catch((err) => {
    process.stdout.write(`${JSON.stringify({ status: `error: ${err.message}` })}\n`);
    process.exit(1);
  });
}

// For send.js: fetch and check one customer. Never throws.
async function trappingFor(brio, customer, config) {
  try {
    const services = await brio.getServices(customer.customerId);
    const hasCritter = services.some((s) => live(s) && isCritter(s));
    const appointments = hasCritter ? await brio.getAppointments(customer.customerId) : [];
    return checkTrapping({ customer, services, appointments, staff: staffDirectory(), danielSlack: config.danielSlackUserId, testMode: config.testMode !== false });
  } catch (err) {
    return { status: `error: ${err.message}` };
  }
}

module.exports = { checkTrapping, trappingFor, staffDirectory, visitDates };
