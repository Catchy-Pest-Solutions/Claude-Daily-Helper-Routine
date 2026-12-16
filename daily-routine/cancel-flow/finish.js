#!/usr/bin/env node
// Cancel form, part 2: the customer finished the form (cancel or freeze) (the Apps Script
// relay forwards { event: "cancel_form_submitted", token, answers }).
// Creates the results task for Steve B (with the exact final bill on a cancel),
// writes the damage warranty waiver into a TermiteShield service's instructions when
// the customer takes the loyalty rate, texts the customer a confirmation,
// logs the outcome on Communications, closes the Cancel Request task, and writes the account history the
// routine summarizes into a task note (note.js).
//
//   node daily-routine/cancel-flow/finish.js --payload $S/payload.json --out $S [--dry-run]
//
// Writes $S/finish.json and $S/context.txt. finish.json status:
//   done           results task created, logged, original task closed
//   already_done   this service on this task was handled before
//   no_record      the link's record isn't in Drive (bad or deleted token)
//   bad_payload    no token / answers in the payload
// --dry-run reads everything and builds the results, but writes nothing to
// Briostack.
require('../lead-followup/lib/proxy');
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

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['payload', 'out'], flags: ['dry-run'] });
  if (!args.out || !args.payload) throw new Error('usage: finish.js --payload payload.json --out DIR [--dry-run]');
  const dry = !!args['dry-run'];
  const out = (o) => {
    const result = { ...o, dryRun: dry, testMode: config.testMode };
    fs.writeFileSync(path.join(args.out, 'finish.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
  };
  const parsed = rules.parsePayload(fs.readFileSync(args.payload, 'utf8'));
  if (!parsed) return out({ status: 'bad_payload', why: 'no token in the payload' });

  const snapshot = await drive.loadRecord(config.driveFolderName, parsed.token);
  if (!snapshot) return out({ status: 'no_record', token: parsed.token });

  const brio = createBriostack({ apiKey: requireEnv(['BRIOSTACK_API_KEY']).BRIOSTACK_API_KEY });
  const nowMs = Date.now();
  const customerId = String(snapshot.customerId);
  const customer = await brio.getCustomer(customerId);
  const comms = await brio.listCommunications(customerId);
  const [services, appointments] = [await brio.getServices(customerId), await brio.getAppointments(customerId)];
  // The plan's newest 6 invoices for the final bill (one quick call); null (bill says "check the
  // invoices") if Briostack doesn't answer.
  const serviceId = rules.normalizeSubmission(parsed.answers).serviceId;
  const invoices = /^\d+$/.test(serviceId) ? await brio.listInvoices(`serviceId="${serviceId}"`, 6).catch(() => null) : null;
  const results = rules.formResults({ raw: parsed.answers, snapshot, customer, nowMs, config, appointments, invoices });
  const base = { form: results.form, taskId: snapshot.taskId, customerId, serviceId: results.plan.serviceId, plan: results.plan.name, outcome: results.outcome, saved: results.saved, bill: results.bill, slack: results.slack };
  if (comms.some((c) => String(c.subject || '').includes(results.communication.subject))) return out({ status: 'already_done', ...base });

  fs.writeFileSync(path.join(args.out, 'context.txt'), await accountHistory({ brio, customerId, comms, appointments, services, nowMs, days: config.contextDays }));
  fs.writeFileSync(path.join(args.out, 'task.txt'), `${results.task.title}\n\n${results.task.description}\n`);
  if (dry) return out({ status: 'done', ...base, resultsTaskId: null, task: results.task, confirmation: { text: results.confirmation, result: 'not sent (dry run)' } });

  // TermiteShield loyalty rate: record the damage warranty waiver in the
  // service's initial and regular instructions (Daniel, Dec 8, 2026).
  let instructions = null;
  if (results.waiverNote) {
    try {
      const service = await brio.getService(customerId, results.plan.serviceId);
      const add = (old) => (String(old || '').includes(rules.WAIVER_MARK) ? String(old) : `${results.waiverNote}\n${String(old || '')}`.trim());
      if ([service.initialServiceInstructions, service.regularServiceInstructions].every((x) => String(x || '').includes(rules.WAIVER_MARK))) instructions = 'already there';
      else {
        await brio.updateService(customerId, results.plan.serviceId, { initialServiceInstructions: add(service.initialServiceInstructions), regularServiceInstructions: add(service.regularServiceInstructions) });
        instructions = 'added';
      }
    } catch (e) {
      instructions = `failed: ${e.message}`.slice(0, 200);
      results.task.description += `\n\nNOTE: Claude couldn't add the warranty line to the service instructions (${instructions}). Add it by hand.`;
    }
  }
  const created = await brio.createTask(results.task);
  const resultsTaskId = created?.taskId ? String(created.taskId) : null;
  // Confirmation text to the customer (test mode: to the test phone).
  const phone = textablePhone(customer);
  const confirmation = { text: results.confirmation, to: null, result: 'no textable number' };
  if (phone) {
    confirmation.to = config.testMode ? config.testPhone : `+1${phone.phone10}`;
    const body = config.testMode ? `TEST for (${phone.phone10.slice(0, 3)}) ${phone.phone10.slice(3, 6)}-${phone.phone10.slice(6)}:\n${results.confirmation}` : results.confirmation;
    const creds = textableCredentials();
    confirmation.result = creds ? await createTextableClient(creds).send({ to: confirmation.to, from: config.textFrom, message: body }).catch((e) => `failed: ${e.message}`) : 'failed: missing Textable credentials';
  }
  const cm = rules.contactMethodFor(comms, customer.primaryPhone?.contactMethodId || customer.primaryEmail?.contactMethodId);
  await brio.createCommunication(customerId, {
    subject: results.communication.subject,
    content: `${config.testMode ? 'TEST MODE\n' : ''}${results.communication.content}${resultsTaskId ? `\n\nResults task: ${resultsTaskId}` : ''}\n\nConfirmation text (${confirmation.result}${confirmation.to ? `, to ${confirmation.to}` : ''}):\n${results.confirmation}`,
    communicationTypeId: 'SMS',
    date: cal.easternIso(nowMs),
    ...(cm ? { contactMethods: [{ contactMethodId: cm }] } : {}),
  });

  let original = 'already closed';
  const task = await brio.getTask(snapshot.taskId).catch(() => null);
  if (task && task.statusId !== rules.DONE) {
    const note = `${rules.PREFIX} Customer finished the ${results.form.toLowerCase()} ${cal.formatDay(nowMs)} ${cal.formatTime(nowMs)}: ${results.outcome} (${results.plan.name}).${resultsTaskId ? ` Next steps are on task ${resultsTaskId}.` : ''}`;
    await brio.updateTask(snapshot.taskId, { statusId: rules.DONE, description: `${task.description || task.title || ''}\n\n${note}`.trim() });
    original = 'closed';
  } else if (!task) original = 'not found';
  return out({ status: 'done', ...base, resultsTaskId, original, confirmation, ...(instructions ? { instructions } : {}) });
}

main().catch((err) => {
  console.error(err.stack || String(err));
  process.exit(1);
});

