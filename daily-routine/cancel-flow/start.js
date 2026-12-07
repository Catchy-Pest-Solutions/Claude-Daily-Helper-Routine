#!/usr/bin/env node
// Cancel form, part 1: the office created a Cancel Request task. Texts the
// customer their one-time link to the cancel page and logs it.
//
//   node daily-routine/cancel-flow/start.js --payload $S/payload.json --out $S [--dry-run]
//
// Writes $S/start.json: { status, ... } and prints it. status:
//   sent           link texted (or, in test mode, texted to the test phone)
//   skipped        not a cancel task (wrong group/assignee, or not open)
//   already_sent   this task's link went out before (Communications entry)
//   no_customer    no customer on the task: noted on the task, nothing sent
//   no_plans       customer has no active plan to cancel: noted on the task
//   no_phone       no textable number: link written on the task for the office
//   text_failed    Textable refused: link written on the task for the office
// --dry-run reads everything and builds the text and page data, but saves,
// sends and writes nothing.
require('../lead-followup/lib/proxy');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { requireEnv, parseArgs } = require('../lead-followup/lib/env');
const { createBriostack } = require('../lead-followup/lib/briostack');
const { createTextableClient, textableCredentials } = require('../src/callReview/textable');
const { textablePhone } = require('../src/callReview/systemTasks');
const cal = require('../src/callReview/calendar');
const rules = require('./lib/rules');
const drive = require('./lib/drive');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const content = JSON.parse(fs.readFileSync(path.join(__dirname, 'content.json'), 'utf8'));

function taskIdFromPayload(raw) {
  const m = /"task_?id"\s*:\s*"?(\d+)/i.exec(raw) || /\/tasks\/(\d+)/.exec(raw);
  return m ? m[1] : null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['payload', 'out', 'task'], flags: ['dry-run'] });
  if (!args.out || (!args.payload && !args.task)) throw new Error('usage: start.js --payload payload.json --out DIR [--dry-run]');
  const dry = !!args['dry-run'];
  const raw = args.payload ? fs.readFileSync(args.payload, 'utf8') : '';
  const taskId = args.task || taskIdFromPayload(raw);
  const out = (o) => {
    const result = { ...o, dryRun: dry, testMode: config.testMode };
    fs.writeFileSync(path.join(args.out, 'start.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
  };
  if (!taskId) return out({ status: 'skipped', why: 'no task ID in the payload' });

  const brio = createBriostack({ apiKey: requireEnv(['BRIOSTACK_API_KEY']).BRIOSTACK_API_KEY });
  const nowMs = Date.now();
  const task = await brio.getTask(taskId).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
  const check = rules.isCancelTask(task, config);
  if (!check.ok) return out({ status: 'skipped', taskId, why: check.why });

  const noteOnTask = async (marker, message) => {
    if (String(task.description || '').includes(marker)) return 'already noted';
    if (!dry) await brio.updateTask(taskId, { description: `${task.description || ''}\n\n${marker} ${message}`.trim() });
    return 'noted on the task';
  };

  if (!task.partyId || String(task.partyRoleTypeId || 'CUSTOMER').toUpperCase() !== 'CUSTOMER') {
    const note = await noteOnTask(`${rules.PREFIX} No customer on this task.`, 'Pick the customer in "For Customer or Lead" and save, and the cancel link goes out.');
    return out({ status: 'no_customer', taskId, note });
  }
  const customerId = String(task.partyId);
  const customer = await brio.getCustomer(customerId);
  const comms = await brio.listCommunications(customerId);
  if (comms.some((c) => String(c.subject || '').includes(rules.sentMarker(taskId)))) return out({ status: 'already_sent', taskId, customerId });

  const [services, appointments, employees] = [await brio.getServices(customerId), await brio.getAppointments(customerId), await brio.listEmployees()];
  const creator = employees.find((e) => String(e.userName || '').toLowerCase() === String(task.createdBy || '').toLowerCase());
  const signer = creator && String(creator.employeeId) !== config.claudeEmployeeId ? String(creator.firstName || '').trim() || null : null;
  const name = [customer.firstName, customer.lastName].map((x) => String(x || '').trim()).filter(Boolean).join(' ');

  const token = crypto.randomBytes(12).toString('base64url');
  const snapshot = rules.buildSnapshot({ token, task, customer, services, appointments, signer, nowMs, config, content });
  if (!snapshot.page.plans.length) {
    const note = await noteOnTask(`${rules.PREFIX} No active plan to cancel.`, `${name || 'This customer'} has no active plan in Briostack, so no cancel link was sent.`);
    return out({ status: 'no_plans', taskId, customerId, name, note });
  }
  const url = rules.linkUrl(config, token);
  const expires = `${cal.formatDay(Date.parse(snapshot.expiresAt))} ${cal.formatTime(Date.parse(snapshot.expiresAt))}`;
  const plans = snapshot.page.plans.map((p) => ({ name: p.name, fee: p.fee, feeReason: snapshot.office.find((o) => o.serviceId === p.serviceId).feeReason }));
  const message = rules.linkText({ firstName: snapshot.page.firstName, url, signerFirst: signer, hours: config.linkHours });
  const phone = textablePhone(customer);
  const base = { taskId, customerId, name, signer, url, expires, plans, message };

  if (!dry) await drive.saveRecord(config.driveFolderName, token, snapshot);

  if (!phone) {
    const note = await noteOnTask(`${rules.PREFIX} No textable number.`, `Send the customer this cancel link by email (expires ${expires}): ${url}`);
    return out({ status: 'no_phone', ...base, note });
  }
  const to = config.testMode ? config.testPhone : `+1${phone.phone10}`;
  const body = config.testMode ? `TEST for (${phone.phone10.slice(0, 3)}) ${phone.phone10.slice(3, 6)}-${phone.phone10.slice(6)}:\n${message}` : message;
  let textResult = 'not sent (dry run)';
  if (!dry) {
    const creds = textableCredentials();
    if (!creds) throw new Error('missing TEXTABLE_ACCOUNT_UID / TEXTABLE_API_TOKEN');
    textResult = await createTextableClient(creds).send({ to, from: config.textFrom, message: body });
  }
  if (!dry && textResult !== 'sent') {
    const note = await noteOnTask(`${rules.PREFIX} The cancel link text didn't go out (${textResult}).`, `Text or email the customer this link (expires ${expires}): ${url}`);
    return out({ status: 'text_failed', ...base, to, textResult, note });
  }
  if (!dry) {
    await brio.createCommunication(customerId, {
      subject: rules.sentMarker(taskId),
      content: `${config.testMode ? `TEST MODE: sent to the test phone ${to}, not the customer.\n` : ''}Texted to ${to}${signer ? `, signed ${signer}` : ''}. Link expires ${expires}.\n\n${message}`,
      communicationTypeId: 'SMS',
      date: cal.easternIso(nowMs),
      ...(rules.contactMethodFor(comms, phone.contactMethodId) ? { contactMethods: [{ contactMethodId: rules.contactMethodFor(comms, phone.contactMethodId) }] } : {}),
    });
  }
  return out({ status: 'sent', ...base, to, textResult });
}

main().catch((err) => {
  console.error(err.stack || String(err));
  process.exit(1);
});
