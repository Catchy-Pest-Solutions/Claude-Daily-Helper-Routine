#!/usr/bin/env node
// Cancel form, part 1: the office created a Cancel Request task. Texts the
// customer their one-time link to the cancel page from the office number,
// emails it from office@ too, and logs it.
//
//   node daily-routine/cancel-flow/start.js --payload $S/payload.json --out $S [--dry-run]
//
// Writes $S/start.json: { status, text, email, ... } and prints it. status:
//   sent           the text and/or the email went out (test mode: to the test phone/email);
//                  the Cancel Request task is closed with a note (Daniel, Dec 9, 2026: once the
//                  link is sent it's the customer's move, the office doesn't follow up)
//   skipped        not a cancel task (wrong group/assignee, or not open)
//   already_sent   this task's link went out before (Communications entry); closes the task
//                  if it's still open
// start.json `closed`: 'closed' / 'failed: ...' (on sent and already_sent).
//   no_customer    no customer on the task: noted on the task, nothing sent
//   no_plans       customer has no active plan to cancel: noted on the task
//   no_contact     no textable number and no email: link written on the task
//   send_failed    text and email both failed: link written on the task
// --dry-run reads everything and builds the text and page data, but saves,
// sends and writes nothing.
//
// start.json always carries the task's `title` and `officeNote` (what the office
// wrote in the description, minus [AI TASK] notes). The routine reads it on a
// dry run first (Daniel, Dec 14, 2026) and passes what it asks for:
//   --sign-company  sign the text, email and confirmation "Catchy Pest Solutions",
//                   not the first name of whoever created the task
//   --no-fee        show no early-cancel fee on the page and bill none
//   --freeze        the customer only wants to pause (Daniel, Dec 16, 2026): send the
//                   freeze form, which offers a 2-4 month pause and nothing about
//                   cancelling. Refused (status freeze_page_not_live) until the live
//                   WordPress page has the freeze mode, so a customer never gets the
//                   cancel page by mistake.
// The note itself always goes to Steve B's results task and Daniel's Slack.
// Every run (dry run too) writes $S/history.txt: the last historyDays of the
// account (Communications tab with bodies, appointments, last ATS text), which
// the routine reads with Gmail to decide between the cancel and freeze forms.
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
const { accountHistory } = require('./lib/history');
const google = require('../lead-followup/lib/google');

const LOGO = path.join(__dirname, '..', 'lead-followup', 'assets', 'logo-email.png');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const content = JSON.parse(fs.readFileSync(path.join(__dirname, 'content.json'), 'utf8'));

function taskIdFromPayload(raw) {
  const m = /"task_?id"\s*:\s*"?(\d+)/i.exec(raw) || /\/tasks\/(\d+)/.exec(raw);
  return m ? m[1] : null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['payload', 'out', 'task'], flags: ['dry-run', 'sign-company', 'no-fee', 'freeze'] });
  if (!args.out || (!args.payload && !args.task)) throw new Error('usage: start.js --payload payload.json --out DIR [--dry-run] [--sign-company] [--no-fee] [--freeze]');
  const dry = !!args['dry-run'];
  const mode = args.freeze ? 'freeze' : 'cancel';
  const raw = args.payload ? fs.readFileSync(args.payload, 'utf8') : '';
  const taskId = args.task || taskIdFromPayload(raw);
  let about = {};
  const out = (o) => {
    const result = { ...o, ...about, form: mode, signCompany: !!args['sign-company'], noFee: !!args['no-fee'], dryRun: dry, testMode: config.testMode };
    fs.writeFileSync(path.join(args.out, 'start.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
  };
  if (!taskId) return out({ status: 'skipped', why: 'no task ID in the payload' });

  const brio = createBriostack({ apiKey: requireEnv(['BRIOSTACK_API_KEY']).BRIOSTACK_API_KEY });
  const nowMs = Date.now();
  const task = await brio.getTask(taskId).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
  if (task) about = { title: String(task.title || '').trim(), officeNote: rules.officeNote(task) || null };
  const check = rules.isCancelTask(task, config);
  if (!check.ok) return out({ status: 'skipped', taskId, why: check.why });

  const noteOnTask = async (marker, message) => {
    if (String(task.description || '').includes(marker)) return 'already noted';
    if (!dry) await brio.updateTask(taskId, { description: `${task.description || ''}\n\n${marker} ${message}`.trim() });
    return 'noted on the task';
  };
  // Link sent: close the Cancel Request task with a note. The relay only forwards open tasks,
  // so the close doesn't start the flow again. finish.js copes with an already-closed task.
  const closeTask = async (how) => {
    if (dry) return 'not closed (dry run)';
    const note = `${rules.PREFIX} ${mode === 'freeze' ? 'Freeze form link' : 'Cancel link'} sent ${how}. Nothing more for the office unless the customer finishes the form (then a results task comes to Steve B). Closing this task.`;
    return brio
      .updateTask(taskId, { statusId: rules.DONE, description: `${task.description || task.title || ''}\n\n${note}`.trim() })
      .then(() => 'closed', (e) => `failed: ${e.message}`.slice(0, 200));
  };

  if (!task.partyId || String(task.partyRoleTypeId || 'CUSTOMER').toUpperCase() !== 'CUSTOMER') {
    const note = await noteOnTask(`${rules.PREFIX} No customer on this task.`, 'Pick the customer in "For Customer or Lead" and save, and the cancel link goes out.');
    return out({ status: 'no_customer', taskId, note });
  }
  const customerId = String(task.partyId);
  const customer = await brio.getCustomer(customerId);
  const comms = await brio.listCommunications(customerId);
  if (rules.sentBefore(comms, taskId)) {
    const closed = await closeTask('earlier (see the Communications tab)');
    return out({ status: 'already_sent', taskId, customerId, closed });
  }

  const [services, appointments, employees] = [await brio.getServices(customerId), await brio.getAppointments(customerId), await brio.listEmployees()];
  const creator = employees.find((e) => String(e.userName || '').toLowerCase() === String(task.createdBy || '').toLowerCase());
  const signer = !args['sign-company'] && creator && String(creator.employeeId) !== config.claudeEmployeeId ? String(creator.firstName || '').trim() || null : null;
  const name = [customer.firstName, customer.lastName].map((x) => String(x || '').trim()).filter(Boolean).join(' ');
  const phone = textablePhone(customer);
  const email = rules.emailOf(customer);
  // What the customer has said lately, for the routine's cancel-or-freeze call.
  fs.writeFileSync(
    path.join(args.out, 'history.txt'),
    await accountHistory({ brio, customerId, comms, appointments, services, nowMs, days: config.historyDays, phone10: phone?.phone10 || null, textable: textableCredentials() || false }),
  );
  about.history = path.join(args.out, 'history.txt');
  about.customerEmail = email?.address || null;

  // The freeze form needs the WordPress page that knows it (marker data-modes on the root div).
  if (mode === 'freeze') {
    const live = await fetch(config.pageUrl).then((r) => r.text()).then((h) => /data-modes="[^"]*\bfreeze\b/.test(h), () => false);
    if (!live) return out({ status: 'freeze_page_not_live', taskId, customerId, name, why: `${config.pageUrl} doesn't have the freeze mode yet (paste wordpress/cancel-page.html into the page)` });
  }

  const token = crypto.randomBytes(12).toString('base64url');
  const snapshot = rules.buildSnapshot({ token, task, customer, services, appointments, signer, nowMs, config, content, noFee: !!args['no-fee'], mode });
  if (!snapshot.page.plans.length) {
    const note = await noteOnTask(`${rules.PREFIX} No active plan to ${mode === 'freeze' ? 'pause' : 'cancel'}.`, `${name || 'This customer'} has no active plan in Briostack, so no ${mode === 'freeze' ? 'freeze' : 'cancel'} link was sent.`);
    return out({ status: 'no_plans', taskId, customerId, name, note });
  }
  const url = rules.linkUrl(config, token);
  const expires = `${cal.formatDay(Date.parse(snapshot.expiresAt))} ${cal.formatTime(Date.parse(snapshot.expiresAt))}`;
  const plans = snapshot.page.plans.map((p) => ({ name: p.name, fee: p.fee, feeReason: snapshot.office.find((o) => o.serviceId === p.serviceId).feeReason }));
  const message = rules.linkText({ firstName: snapshot.page.firstName, url, signerFirst: signer, hours: config.linkHours, mode });
  const base = { taskId, customerId, name, signer, url, expires, plans, message };

  if (!dry) await drive.saveRecord(config.driveFolderName, token, snapshot);

  if (!phone && !email) {
    const note = await noteOnTask(`${rules.PREFIX} No textable number or email.`, `Get the customer this ${mode === 'freeze' ? 'freeze' : 'cancel'} link (expires ${expires}): ${url}`);
    return out({ status: 'no_contact', ...base, note });
  }

  // Text (office number) and email (office@), each when we have it.
  const text = { to: null, result: phone ? 'not sent (dry run)' : 'no textable number' };
  if (phone) {
    text.to = config.testMode ? config.testPhone : `+1${phone.phone10}`;
    const body = config.testMode ? `TEST for (${phone.phone10.slice(0, 3)}) ${phone.phone10.slice(3, 6)}-${phone.phone10.slice(6)}:\n${message}` : message;
    if (!dry) {
      const creds = textableCredentials();
      text.result = creds ? await createTextableClient(creds).send({ to: text.to, from: config.textFrom, message: body }).catch((e) => `failed: ${e.message}`) : 'failed: missing Textable credentials';
    }
  }
  const mail = { to: null, result: email ? 'not sent (dry run)' : 'no email' };
  if (email) {
    mail.to = config.testMode ? config.testEmail : email.address;
    const m = rules.linkEmail({ firstName: snapshot.page.firstName, url, signerFirst: signer, hours: config.linkHours, mode });
    if (!dry) {
      mail.result = await google
        .sendMail({
          fromName: signer ? `${signer} at Catchy Pest Solutions` : 'Catchy Pest Solutions',
          fromEmail: config.senderEmail,
          to: mail.to,
          subject: config.testMode ? `TEST for ${email.address}: ${m.subject}` : m.subject,
          text: m.text,
          html: m.html,
          inline: [{ cid: 'catchy-logo', filename: 'catchy-pest-solutions.png', mimeType: 'image/png', data: fs.readFileSync(LOGO) }],
        })
        .then(() => 'sent', (e) => `failed: ${e.message}`);
    }
  }
  const sent = { text, email: mail };
  if (dry) return out({ status: 'sent', ...base, ...sent });
  if (text.result !== 'sent' && mail.result !== 'sent') {
    const note = await noteOnTask(`${rules.PREFIX} The ${mode === 'freeze' ? 'freeze' : 'cancel'} link didn't go out (text: ${text.result}; email: ${mail.result}).`, `Get the customer this link (expires ${expires}): ${url}`);
    return out({ status: 'send_failed', ...base, ...sent, note });
  }
  const lines = [
    config.testMode ? 'TEST MODE: sent to the test phone/email, not the customer.' : null,
    `Text: ${text.result}${text.to ? ` (${text.to})` : ''}. Email: ${mail.result}${mail.to ? ` (${mail.to})` : ''}.`,
    `${signer ? `Signed ${signer}. ` : ''}Link expires ${expires}.`,
    '',
    message,
  ].filter((x) => x !== null);
  const cmId = rules.contactMethodFor(comms, text.result === 'sent' ? phone.contactMethodId : email?.contactMethodId);
  await brio.createCommunication(customerId, {
    subject: rules.sentMarker(taskId, mode),
    content: lines.join('\n'),
    communicationTypeId: text.result === 'sent' ? 'SMS' : 'EMAIL_COMMUNICATION',
    date: cal.easternIso(nowMs),
    ...(cmId ? { contactMethods: [{ contactMethodId: cmId }] } : {}),
  });
  const how = [text.result === 'sent' ? 'by text' : null, mail.result === 'sent' ? 'by email' : null].filter(Boolean).join(' and ');
  const closed = await closeTask(`${cal.formatDay(nowMs)} ${cal.formatTime(nowMs)} ${how}${config.testMode ? ' (TEST MODE: to the test phone/email)' : ''}`);
  return out({ status: 'sent', ...base, ...sent, closed });
}

main().catch((err) => {
  console.error(err.stack || String(err));
  process.exit(1);
});
