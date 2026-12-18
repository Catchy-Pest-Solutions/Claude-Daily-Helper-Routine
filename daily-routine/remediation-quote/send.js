#!/usr/bin/env node
// Step 3: the quote goes out.
//   node daily-routine/remediation-quote/send.js --dir $S [--dry-run]
// 1. quote.pdf into the draft's Drive folder, shared by link (and the memo)
// 2. text and email to the customer (test mode: Daniel's test phone and email)
// 3. Briostack: the 12509 service's instructions (both options), the PDF on
//    the Documents tab, a Communications entry
// 4. the record in Drive (the rep app's "Your sent quotes") and the sheet row
// 5. $S/slack.json: the DMs for the routine to send (rep, Daniel)
// 6. accepted on site (the customer picked an option on the rep's phone):
//    $S/sold-event.json for sold.js, named in the status as soldEvent
// Prints one JSON status; each step's result is in $S/send.json.
// --dry-run: writes nothing outside $S, prints what it would send.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('../lead-followup/lib/env');
const { createBriostack } = require('../lead-followup/lib/briostack');
const google = require('../lead-followup/lib/google');
const { escapeHtml } = require('../lead-followup/lib/template');
const { createTextableClient, textableCredentials } = require('../src/callReview/textable');
const drive = require('./lib/drive');
const R = require('./lib/record');
const P = require('./lib/pricing');
const scope = require('./lib/scope');
const out = require('./lib/outbound');
const { loadConfig, readJson, writeJson, mayWriteBriostack, LOG_PREFIX, TEST_LOG_PREFIX } = require('./lib/common');

const $ = (n) => P.dollars(n);
const fmtPhone = (d) => (d ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : '');

function emailHtml(paragraphs) {
  const p = paragraphs.map((t) => `<p style="margin:0 0 14px">${escapeHtml(t).replace(/https?:\/\/\S+/g, (u) => `<a href="${u}" style="color:#11960B">${u}</a>`)}</p>`).join('');
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#0E120E;max-width:560px">${p}</div>`;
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
  const args = parseArgs(process.argv.slice(2), { values: ['dir'], flags: ['dry-run'] });
  const dir = args.dir;
  if (!dir) throw new Error('usage: send.js --dir <dir> [--dry-run]');
  const dry = !!args['dry-run'];
  const config = loadConfig();
  const record = readJson(path.join(dir, 'record.json'));
  const contact = readJson(path.join(dir, 'contact.json'));
  const pdf = fs.readFileSync(path.join(dir, 'quote.pdf'));
  const sendFile = path.join(dir, 'send.json');
  if (!dry && fs.existsSync(sendFile) && readJson(sendFile).status === 'sent') throw new Error('already sent from this folder');
  const test = config.testMode;
  const nowMs = Date.now();
  const results = {};
  const signed = !!record.accepted?.signature;
  const filename = `Catchy Pest Solutions ${signed ? 'signed agreement' : 'quote'} ${record.quoteId}.pdf`;

  // 1. Links.
  // (A re-run reuses the links and the record file from the last try.)
  let links = record.links || { pdf: 'https://drive.google.com/file/d/DRY-RUN/view', memo: record.memo ? 'https://drive.google.com/file/d/DRY-RUN-MEMO/view' : null };
  if (!dry && !record.links) {
    const pdfId = await drive.upload({ parent: record.folderId, name: filename, mimeType: 'application/pdf', data: pdf });
    links = { pdf: await drive.share(pdfId), memo: null };
    if (record.memo) await step(results, 'memo', async () => (links.memo = await drive.share(record.memo.fileId)) && 'shared');
  }
  record.links = links;
  record.photosUrl = links.pdf;
  const msg = R.messages(record, links, config);
  const testLabel = test ? `TEST for ${record.customer.name} (${fmtPhone(contact.customerPhone) || 'no phone'}, ${contact.customerEmail || 'no email'}):\n` : '';

  // 2. Text and email.
  const textBody = testLabel + msg.text;
  const subject = (test ? `[TEST for ${record.customer.name}] ` : '') + msg.email.subject;
  if (dry) {
    results.text = contact.textTo ? 'dry run' : 'no textable number';
    results.email = contact.emailTo ? 'dry run' : 'no email';
  } else {
    await step(results, 'text', async () => {
      if (!contact.textTo) return 'no textable number';
      const creds = textableCredentials();
      if (!creds) return 'failed: missing Textable credentials';
      return createTextableClient(creds).send({ to: `+1${contact.textTo}`, from: config.textFrom, message: textBody });
    });
    await step(results, 'email', async () => {
      if (!contact.emailTo) return 'no email';
      const paragraphs = test ? [testLabel.trim(), ...msg.email.paragraphs] : msg.email.paragraphs;
      await google.sendMail({ fromName: config.senderName, fromEmail: config.senderEmail, to: contact.emailTo, subject, text: paragraphs.join('\n\n'), html: emailHtml(paragraphs), attachments: [{ filename, mimeType: 'application/pdf', data: pdf }] });
      return 'sent';
    });
  }
  const delivered = [results.text, results.email].some((r) => r === 'sent');

  // 3. Briostack.
  record.briostack = { serviceId: null };
  if (!mayWriteBriostack(config, record.customer.customerId)) results.briostack = 'skipped (test mode: not a test customer)';
  else if (dry) results.briostack = 'dry run';
  else {
    const brio = createBriostack();
    const svc = await step(results, 'service', () => out.ensureService(brio, record, contact, config));
    if (svc?.serviceId) {
      record.briostack.serviceId = svc.serviceId;
      await step(results, 'instructions', async () => (await out.setInstructions(brio, record, svc.serviceId, scope.quoteSummary(record))) || 'written');
    }
    await step(results, 'document', async () => {
      await brio.uploadCustomerDocument(record.customer.customerId, { filename, name: `${signed ? 'Signed agreement' : 'Remediation quote'} ${record.quoteId}`, mimeType: 'application/pdf', data: pdf, visibleToCustomer: true, visibleToTechnician: true });
      return 'uploaded';
    });
    await step(results, 'log', async () => {
      const prefix = test ? TEST_LOG_PREFIX : LOG_PREFIX;
      const content = [
        `${prefix} ${record.quoteId} by ${record.rep.name}: Complete ${$(record.options.complete.total)}, Essential ${$(record.options.essential.total)}. Good through ${record.validUntil}.`,
        R.askedFor(record).length ? `Customer asked for (nothing found for it on the visit): ${R.askedFor(record).join(', ')}.` : null,
        `Text to ${fmtPhone(contact.textTo) || 'nobody'}: ${results.text}. Email to ${contact.emailTo || 'nobody'}: ${results.email}.`,
        `PDF: ${links.pdf}`,
        links.memo ? `Voice memo: ${links.memo}` : null,
        '',
        `Text: ${textBody}`,
        '',
        scope.quoteText(record),
      ].filter((x) => x !== null).join('\n');
      // The entry's type has to match its contact method.
      const byEmail = !!contact.contactIds.email;
      await out.logEntry(brio, record, { subject: `${prefix} ${record.quoteId}`, content, typeId: byEmail ? 'EMAIL_COMMUNICATION' : 'SMS', contactMethodId: byEmail ? contact.contactIds.email : contact.contactIds.phone, nowMs });
      return 'logged';
    });
  }

  // 4. Record and sheet.
  record.status = 'sent';
  record.sendResults = results;
  if (!dry) {
    await step(results, 'record', async () => {
      const root = await drive.rootFolder(config.driveFolder);
      if (!record.recordFileId) record.recordFileId = await drive.saveRecord(root, record);
      await drive.saveRecord(root, record, record.recordFileId); // with its own ID inside
      return 'saved';
    });
    await step(results, 'sheet', () => out.upsertSheetRow(config, R.sheetRow(record)));
  }
  if (!dry) writeJson(path.join(dir, 'record.json'), record);

  // 5. Slack (the routine sends these).
  const dms = [];
  if (test) dms.push({ to: config.danielSlackUserId, text: `TEST (live, this goes to ${record.rep.name}):\n${msg.slack}` });
  else {
    dms.push({ to: record.rep.slack, text: msg.slack });
    const yes = record.accepted ? record.options[record.accepted.option] : null;
    if (record.rep.slack !== config.danielSlackUserId) dms.push({ to: config.danielSlackUserId, text: yes ? `Sold on site by ${record.rep.name}: ${record.customer.name}, ${yes.name} ${$(yes.total)}. ${links.pdf}` : `Quote sent by ${record.rep.name}: ${record.customer.name}, Complete ${$(record.options.complete.total)} / Essential ${$(record.options.essential.total)}. ${links.pdf}` });
  }
  const problems = Object.entries(results).filter(([, v]) => typeof v === 'string' && v.startsWith('failed')).map(([k, v]) => `${k} ${v}`);
  if (!delivered && !dry) problems.unshift('the customer got neither the text nor the email');
  writeJson(path.join(dir, 'slack.json'), { dms, problems });

  // Accepted on site: the sold event for sold.js (run it with its own --out,
  // it writes its own slack.json).
  let soldEvent = null;
  if (record.accepted && record.recordFileId && !dry) {
    soldEvent = path.join(dir, 'sold-event.json');
    writeJson(soldEvent, { event: 'remediation_quote_sold', quoteId: record.quoteId, recordFileId: record.recordFileId, option: record.accepted.option, plan: record.accepted.plan, plans: record.accepted.plans || [], rep: record.rep.id, onSite: true });
  }
  const status = { status: dry ? 'dry_run' : delivered ? 'sent' : 'not_delivered', quoteId: record.quoteId, test, results, problems, pdf: links.pdf, accepted: record.accepted || null, soldEvent };
  if (!dry) writeJson(sendFile, status);
  console.log(JSON.stringify(status, null, 1));
  if (dry) console.log(`\nTEXT:\n${textBody}\n\nEMAIL: ${subject}\n${msg.email.paragraphs.join('\n\n')}\n\nSLACK:\n${dms.map((d) => `${d.to}: ${d.text}`).join('\n')}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`send failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { emailHtml };
