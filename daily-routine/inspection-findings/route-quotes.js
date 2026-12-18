#!/usr/bin/env node
// Step 0 of the inspection findings routine (ROUTINE_PROMPT.md): tell each
// tech which customers on today's route already have an open quote, so
// they don't post the same thing again (Daniel, Dec 2).
//
//   node route-quotes.js --out $S [--now ISO] [--no-sheet]
//
// Reads today's Briostack appointments and the Leads sheet. A customer on a
// tech's route is listed when the sheet has a "quoted" row for that
// customer ID whose "Credit good through" date (the 90-day offer) hasn't
// passed. A quote is left out when today's visit is for that same plan
// (the customer said yes and this is the service).
// Writes $S/route-quotes.json ({ date, messages: [{ tech, slackUser,
// channel, text, customers }] }, one per tech with at least one customer)
// and prints one JSON line. Sends nothing: the routine sends each text as
// a direct message from Daniel to the tech (channel = the tech's Slack
// user ID; Daniel, Dec 2: not the office channel).
require('../lead-followup/lib/proxy');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('../lead-followup/lib/env');
const { createBriostack } = require('../lead-followup/lib/briostack');
const cal = require('../src/callReview/calendar');
const sheet = require('./lib/sheet');
const pricing = require('./lib/pricing');
const { loadConfig } = require('./lib/common');
const { shortDate } = require('./lib/quote');

const SKIP_STATUS = /NOT[_ ]HAPPENING|CANCEL/i;

// Today's appointments by tech (Slack user ID), skipping place holders and
// visits that aren't happening.
function routesByTech(appointments, config) {
  const byEmployee = new Map();
  for (const [slackUser, t] of Object.entries(config.technicians)) for (const id of [t.employeeId, ...(t.otherEmployeeIds || [])]) byEmployee.set(String(id), slackUser);
  const out = new Map();
  for (const a of appointments) {
    if (SKIP_STATUS.test(String(a.statusId || '')) || /place ?holder/i.test(String(a.appointmentTypeName || ''))) continue;
    const slackUser = byEmployee.get(String(a.primaryTechnicianId || ''));
    if (!slackUser) continue;
    if (!out.has(slackUser)) out.set(slackUser, []);
    out.get(slackUser).push(a);
  }
  return out;
}

// Open quotes on the sheet for one customer: "quoted" and still good today.
// The plan key is the end of the Post ID ("<ts>:<plan>").
function openQuotes(rows, customerId, today) {
  return rows
    .filter((r) => String(r['Customer ID']) === String(customerId) && r.Status === 'quoted' && sheet.toYmd(r['Credit good through']) >= today)
    .map((r) => ({ plan: String(r['Post ID']).split(':')[1] || null, planName: r.Plan, quote: r.Quote ? `$${sheet.toNumber(r.Quote).toLocaleString('en-US')}` : '', quoted: sheet.toYmd(r['Visit date']), until: sheet.toYmd(r['Credit good through']), tech: r.Tech }));
}

const shortPlan = (name) => String(name || '').replace(/^HomeShield\s+/i, '').replace(/^Carolina\s+/i, '').replace(/\s*\((no exclusion|home [^)]*sq ft)\)/i, '');

function techMessages({ appointments, rows, config, today }) {
  const messages = [];
  for (const [slackUser, appts] of routesByTech(appointments, config)) {
    const tech = config.technicians[slackUser];
    const customers = [];
    const seen = new Set();
    for (const a of appts) {
      if (!a.customerId || seen.has(String(a.customerId))) continue;
      seen.add(String(a.customerId));
      const visitPlans = appts.filter((x) => String(x.customerId) === String(a.customerId)).map((x) => pricing.planOfCategory(String(x.serviceCategoryId || '').trim(), config));
      const quotes = openQuotes(rows, a.customerId, today).filter((q) => !visitPlans.includes(q.plan));
      if (!quotes.length) continue;
      const name = [a.customerFirstName, a.customerLastName].filter(Boolean).join(' ').trim() || `customer ${a.customerId}`;
      customers.push({ customerId: String(a.customerId), name, address: a.serviceAddress?.address || '', quotes });
    }
    if (!customers.length) continue;
    const lines = customers.map((c) => `• ${c.name}${c.address ? `, ${c.address}` : ''}: ${c.quotes.map((q) => `${shortPlan(q.planName)}${q.quote ? ` ${q.quote}` : ''} (quoted ${shortDate(q.quoted)}, open until ${shortDate(q.until)})`).join('; ')}`);
    const text = [
      "Already quoted on today's route. No need to post these again for the same problem:",
      ...lines,
      "Something new that needs a different plan still counts, so post that as usual. If the customer asks, the office can answer questions about their quote.",
    ].join('\n');
    messages.push({ tech: tech.fullName || tech.name, slackUser, channel: slackUser, text, customers });
  }
  return messages;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['out', 'now'], flags: ['no-sheet'] });
  if (!args.out) throw new Error('usage: route-quotes.js --out DIR [--now ISO] [--no-sheet]');
  const config = loadConfig();
  const test = config.testMode !== false;
  const today = cal.toEastern(args.now ? Date.parse(args.now) : Date.now()).date;
  const sheetId = test ? config.sheet.testId : config.sheet.liveId;
  const rows = sheetId && !args['no-sheet'] ? (await sheet.readSheet(sheetId)).items : [];
  const brio = createBriostack({ pauseMs: 800 });
  const appointments = [];
  for (let start = 0; start < 1000; start += 100) {
    const page = await brio.listAppointmentsOn(today, start);
    appointments.push(...page);
    if (page.length < 100) break;
  }
  const messages = techMessages({ appointments, rows, config, today });
  fs.mkdirSync(args.out, { recursive: true });
  const file = path.join(args.out, 'route-quotes.json');
  fs.writeFileSync(file, JSON.stringify({ date: today, testMode: test, messages }, null, 2));
  process.stdout.write(`${JSON.stringify({ date: today, appointments: appointments.length, techs: messages.length, customers: messages.reduce((n, m) => n + m.customers.length, 0), path: file, testMode: test })}\n`);
}

if (require.main === module) {
  main().catch((err) => {
    process.stdout.write(`${JSON.stringify({ error: err.message })}\n`);
    process.exit(1);
  });
}

module.exports = { routesByTech, openQuotes, techMessages };
