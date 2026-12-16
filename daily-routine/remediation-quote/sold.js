#!/usr/bin/env node
// "Customer said yes" in the rep app (event remediation_quote_sold).
//   node daily-routine/remediation-quote/sold.js --event $S/payload.json --out $S [--dry-run]
// 1. the 12509 service's instructions become the crew work order
// 2. one Initial appointment per crew day, unassigned, from the job start
//    date (encapsulation from March 1, 2027); the price on day 1
// 3. an office task (unassigned, any office staff; test mode: Daniel): the
//    agreement (signed on site, or send it for e-signature), the deposit, schedule
// 4. the record (status sold) and the sheet row; $S/slack.json for the routine
// Prints one JSON status: sold | already_sold | error.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('../lead-followup/lib/env');
const { createBriostack } = require('../lead-followup/lib/briostack');
const cal = require('../src/callReview/calendar');
const drive = require('./lib/drive');
const R = require('./lib/record');
const P = require('./lib/pricing');
const out = require('./lib/outbound');
const { launch } = require('../lead-followup/lib/chrome');
const { renderString } = require('../lead-followup/lib/template');
const scope = require('./lib/scope');
const { loadConfig, writeJson, mayWriteBriostack, parseEvent, LOGO } = require('./lib/common');

const $ = (n) => P.dollars(n);

// The crew's work order as a PDF (Briostack's instructions hold only 255
// characters): on the Documents tab for technicians, not the customer.
async function workOrderPdf(record, plan, config, dir, { today, soldBy }) {
  const lines = plan.instructions.split('\n').map((t) => ({ text: t || ' ', cls: /^[A-Z][A-Z ,'()]+:/.test(t) ? 'h' : '' }));
  const html = renderString(fs.readFileSync(path.join(__dirname, 'templates', 'workorder.html'), 'utf8'), [{
    testMode: config.testMode,
    logoUrl: `file://${LOGO}`,
    quoteId: record.quoteId,
    soldDate: today,
    soldBy,
    customerName: record.customer.name,
    customerId: record.customer.customerId,
    address: record.customer.address,
    optionName: plan.option.name,
    total: $(plan.option.total),
    days: plan.days,
    start: plan.start,
    lines,
  }]);
  const htmlPath = path.join(dir, 'workorder.html');
  fs.writeFileSync(htmlPath, html);
  const chrome = await launch();
  try {
    const page = await chrome.open(htmlPath, { width: 816, height: 1056 });
    const pdf = await page.pdf();
    await page.close();
    fs.writeFileSync(path.join(dir, 'workorder.pdf'), pdf);
    return pdf;
  } finally {
    await chrome.close();
  }
}

async function step(results, name, fn) {
  try {
    results[name] = await fn();
  } catch (err) {
    results[name] = `failed: ${err.message}`;
  }
  return results[name];
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['event', 'out'], flags: ['dry-run'] });
  if (!args.event || !args.out) throw new Error('usage: sold.js --event <payload.json> --out <dir> [--dry-run]');
  const dry = !!args['dry-run'];
  const event = parseEvent(fs.readFileSync(args.event, 'utf8'));
  if (event.event !== 'remediation_quote_sold') throw new Error(`not a sold event: ${event.event}`);
  fs.mkdirSync(args.out, { recursive: true });
  const config = loadConfig();
  const record = await drive.readJson(event.recordFileId);
  if (record.quoteId !== event.quoteId) throw new Error('the record does not match the event');
  if (record.status === 'sold') {
    const s = { status: 'already_sold', quoteId: record.quoteId, sold: record.sold };
    console.log(JSON.stringify(s));
    return;
  }
  const rep = config.reps.find((r) => r.id === event.rep);
  const nowMs = Date.now();
  const today = cal.toEastern(nowMs).date;
  const soldBy = rep ? rep.name : event.rep;
  // Core plans they're adding (Signature, Critter, TermiteShield): from the
  // "Customer said yes" tap, else what they took on site.
  const planKeys = (Array.isArray(event.plans) ? event.plans : record.accepted?.plans || []).filter((k) => (record.core?.plans || []).some((p) => p.key === k));
  record.sold = { plans: planKeys };
  const plan = R.soldPlan(record, event.option, event.plan, config, { today, soldBy });
  const pdf = await workOrderPdf(record, plan, config, args.out, { today, soldBy });
  const results = {};
  const contact = { serviceAddress: null };

  if (!mayWriteBriostack(config, record.customer.customerId)) results.briostack = 'skipped (test mode: not a test customer)';
  else if (dry) results.briostack = 'dry run';
  else {
    const brio = createBriostack();
    // The service from when the quote went out (else find or make one).
    let serviceId = record.briostack?.serviceId || null;
    if (!serviceId) {
      const c = await brio.getCustomer(record.customer.customerId);
      contact.serviceAddress = c?.primaryAddress || null;
      serviceId = (await step(results, 'service', () => out.ensureService(brio, record, contact, config)))?.serviceId || null;
    }
    if (serviceId) {
      await step(results, 'instructions', async () => (await out.setInstructions(brio, record, serviceId, scope.soldSummary(record, event.option, event.plan, plan))) || 'written');
      await step(results, 'appointments', () => out.createJobAppointments(brio, record, serviceId, plan, config));
    }
    await step(results, 'workOrder', async () => {
      await brio.uploadCustomerDocument(record.customer.customerId, { filename: `Work order ${record.quoteId}.pdf`, name: `Work order ${record.quoteId}`, mimeType: 'application/pdf', data: pdf, visibleToCustomer: false, visibleToTechnician: true });
      return 'uploaded';
    });
    await step(results, 'task', async () => {
      const t = await brio.createTask(out.officeTask(record, plan, config, nowMs));
      return t?.taskId ? `task ${t.taskId}` : 'created';
    });
  }

  record.status = 'sold';
  record.sold = { option: event.option, plan: event.plan, plans: planKeys, date: today, by: rep ? rep.name : event.rep, total: plan.option.total, deposit: plan.deposit, start: plan.start, days: plan.days, results };
  if (!dry) {
    await step(results, 'record', async () => {
      const root = await drive.rootFolder(config.driveFolder);
      await drive.saveRecord(root, record, event.recordFileId);
      return 'saved';
    });
    await step(results, 'sheet', () => out.upsertSheetRow(config, R.sheetRow(record)));
  }

  const sig = record.accepted?.option === event.option ? record.accepted.signature : null;
  const line = `SOLD: ${record.customer.name} (#${record.customer.customerId}) took ${plan.option.name} for ${$(plan.option.total)}, ${plan.plan.label.toLowerCase()}. ${plan.deposit ? `Deposit ${$(plan.deposit)} before scheduling. ` : ''}${plan.days} crew day(s) unassigned from ${plan.start}.${plan.batVisits?.length ? ` Bat ${plan.batVisits.map((v) => `${v.visit.replace('bat ', '')} visit ${v.date}`).join(', ')}.` : ''}${planKeys.length ? ` Also adding ${scope.soldPlans(record).map((p) => `${p.short} (${$(p.initial)} + ${$(p.every4Weeks)}/4 wk)`).join(', ')}: the office sets ${planKeys.length > 1 ? 'them' : 'it'} up.` : ''}`;
  const next = sig ? `Signed on site by ${sig.name}: nothing else to send.` : 'The office sends the agreement for e-signature (it\'s in their task).';
  const dms = config.testMode
    ? [{ to: config.danielSlackUserId, text: `TEST (live, this goes to ${record.rep.name} and you):\n${line}\n${next}` }]
    : [
        { to: record.rep.slack, text: `Nice work! ${line}\n${next}` },
        ...(record.rep.slack !== config.danielSlackUserId ? [{ to: config.danielSlackUserId, text: line }] : []),
      ];
  const problems = Object.entries(results).filter(([, v]) => typeof v === 'string' && v.startsWith('failed')).map(([k, v]) => `${k} ${v}`);
  writeJson(path.join(args.out, 'slack.json'), { dms, problems });
  const status = { status: dry ? 'dry_run' : 'sold', quoteId: record.quoteId, option: event.option, plan: event.plan, total: plan.option.total, appointments: plan.appointments, results, problems };
  writeJson(path.join(args.out, 'sold.json'), status);
  console.log(JSON.stringify(status, null, 1));
  if (dry) console.log(`\nWORK ORDER:\n${plan.instructions}\n\nTASK: ${plan.task.title}\n${plan.task.description}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`sold failed: ${err.message}`);
    process.exit(1);
  });
}
