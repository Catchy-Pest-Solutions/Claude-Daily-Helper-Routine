#!/usr/bin/env node
// Briostack's own automatic tasks (createdBy "system"), handled by the daily
// call review (Daniel, Dec 1, 2026). Each one is acted on, logged on the
// customer's Communications tab, then closed:
//
//   DOCUMENT_REVIEW  "There is an oustanding electronic signature document."
//                    (made at 2 PM ET once a document is unsigned for
//                    2 days) -> text the customer their signing link(s).
//   DOCUMENT_EXPIRED "An electronic signature document passed the expiration
//                    date." (2 PM ET, 20 days after sending) -> log that the
//                    agreement was never signed and when it was emailed.
//   BILLING          "Auto Invoice Payment Failed" (about 8 AM ET) -> text
//                    and email the customer to call or update their card in
//                    the customer portal, unless the invoice is already paid.
//
// Found in the live API (Dec 1, 2026):
// - The signing link only lives in the "Please sign: ..." email Briostack
//   logs on Communications when someone sends a document
//   (.../office/documentSignature?authKey=...). That email doesn't say which
//   service it's for, so every Please-sign link from the last 20 days is
//   sent (customers rarely have more than one).
// - Task descriptions: "The electronic signature document with ID 18173 on
//   service 22012 has been outstanding for more than 5 days." / "... with ID
//   18031 on service 21670 passed its expiration date ..." / "Customer
//   #17640 auto invoice payment for invoice #40784 for $29.00 on 11/28/2026
//   failed after 1 attempts with this message: Payment was not authorized."
// - PATCH tasks/{id} {statusId: ORDER_REQMNT_COMPLETED} closes a task.
//
// A task stays open whenever its message couldn't go out, so the office
// still sees it. Retries are safe: every log entry's subject names the task
// ("(task 102797)"), and a task with one is only closed, never re-sent.
//
// Standalone: node src/callReview/systemTasks.js [--dry-run]
const fs = require('node:fs');
const path = require('node:path');
const cal = require('./calendar');
const { normalizePhone, formatPhone } = require('./callAnalysis');

const OPEN = 'ORDER_REQMNT_CREATED';
const DONE = 'ORDER_REQMNT_COMPLETED';
const PREFIX = '[AI TASK]';
const DAY_MS = 24 * 3600 * 1000;
const TYPES = ['DOCUMENT_REVIEW', 'DOCUMENT_EXPIRED', 'BILLING'];
const SIGN_LINK = /https:\/\/[a-z0-9.-]+\.briostack\.com\/office\/documentSignature\?authKey=[A-Za-z0-9_\-]+/g;

const money = (n) => `$${Number(n).toFixed(2)}`;
const fullName = (c) => [c?.firstName, c?.lastName].map((x) => String(x || '').trim()).filter(Boolean).join(' ');
const firstName = (c) => {
  const f = String(c?.firstName || '').trim().split(/\s+/)[0] || '';
  return /^[A-Za-z][A-Za-z'-]+$/.test(f) ? f[0].toUpperCase() + f.slice(1).toLowerCase() : null;
};
const longDate = (ms) => new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric' });

// "The electronic signature document with ID 18173 on service 22012 ..."
function parseDocument(description) {
  const m = /document with ID (\d+) on service (\d+)/i.exec(String(description || ''));
  return m ? { documentId: m[1], serviceId: m[2] } : null;
}

// "Customer #17640 auto invoice payment for invoice #40784 for $29.00 on
// 11/28/2026 failed after 1 attempts with this message: Payment was not
// authorized."
function parseBilling(description) {
  const d = String(description || '');
  const invoice = /invoice #(\d+)/i.exec(d)?.[1] || null;
  const amount = /for \$([\d,]+(?:\.\d+)?)/i.exec(d)?.[1];
  const date = /on (\d{1,2}\/\d{1,2}\/\d{4})/.exec(d)?.[1] || null;
  const reason = /with this message:\s*(.+?)\s*$/is.exec(d)?.[1]?.replace(/\.\s*$/, '') || null;
  return { invoiceId: invoice, amount: amount ? Number(amount.replace(/,/g, '')) : null, date, reason };
}

// A number Briostack says can take texts: primary first, then secondary.
function textablePhone(customer) {
  for (const p of [customer?.primaryPhone, customer?.secondaryPhone]) {
    const digits = normalizePhone(p?.number);
    if (digits && p.textNotifications !== false) return { phone10: digits, contactMethodId: p.contactMethodId };
  }
  return null;
}

function emailOf(customer) {
  const e = customer?.primaryEmail;
  const address = String(e?.address || '').trim();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address) ? { address, contactMethodId: e.contactMethodId } : null;
}

function signingText({ name, links, settings }) {
  const hi = name ? `Hi ${name}, this` : 'Hi, this';
  const what = links.length > 1 ? 'your service agreements are ready to sign' : 'your service agreement is ready to sign';
  return [
    `${hi} is ${settings.signedAs} with Catchy Pest Solutions. Just a friendly reminder that ${what}:`,
    ...links,
    `It only takes a minute. Any questions, call or text us at ${settings.officePhone}. Thank you!`,
  ].join('\n');
}

// The login line comes from the customer's Briostack account: their primary
// email is their portal username. With no email on file there's no portal
// line, just the office number.
function billingMessages({ name, bill, amountDue, email, settings }) {
  const amount = bill.amount != null ? `of ${money(bill.amount)} ` : '';
  const when = bill.date ? ` on ${bill.date.replace(/\/\d{4}$/, '')}` : '';
  const expired = /expir/i.test(bill.reason || '');
  const why = expired ? ' because the card on file has expired' : bill.reason ? ` ("${bill.reason}")` : '';
  const fix = expired ? 'add your new card' : 'update your card';
  const fixIt = expired ? 'add it' : 'update it';
  const balance = amountDue != null && bill.amount != null && amountDue > bill.amount + 0.005 ? ` Your current balance is ${money(amountDue)}.` : '';
  const portal = email
    ? `, or ${fixIt} yourself anytime in your customer portal at ${settings.portalUrl} (just log in with your email address, ${email.address})`
    : '';
  const text =
    `${name ? `Hi ${name}, this` : 'Hi, this'} is ${settings.signedAs} with Catchy Pest Solutions. Your automatic payment ${amount}${when} didn't go through${why}.${balance} ` +
    `Please call us at ${settings.officePhone} to ${fix}${portal}. Thank you!`;
  const emailBody = email
    ? [
        `Hi ${name || 'there'},`,
        `Your automatic payment ${amount}for invoice #${bill.invoiceId}${bill.date ? ` on ${bill.date}` : ''} didn't go through.${expired ? ' The card we have on file has expired.' : bill.reason ? ` The card on file returned: "${bill.reason}."` : ''}${balance}`,
        `To ${fix}, give us a call at ${settings.officePhone}, or take care of it yourself anytime in your customer portal:\n${settings.portalUrl}\nJust log in with your email address, ${email.address}.`,
        `Thank you!\n${settings.signedAs}\nCatchy Pest Solutions`,
      ].join('\n\n')
    : null;
  return { text: text.replace(/ {2,}/g, ' '), emailSubject: "Your automatic payment didn't go through", emailBody };
}

// Everything one run needs about a customer, fetched once.
function customerCache(brio) {
  const cache = new Map();
  return (id) => {
    if (!cache.has(id)) {
      cache.set(id, (async () => {
        const [customer, comms] = [await brio.getCustomer(id), await brio.listCommunications(id)];
        return { customer, comms };
      })());
    }
    return cache.get(id);
  };
}

// Please-sign emails sent in the window, newest first, with their links.
async function signingEmails(brio, customerId, comms, { fromMs, toMs }) {
  const found = comms
    .filter((c) => /^please sign/i.test(String(c.subject || '').trim()))
    .map((c) => ({ ...c, ms: Date.parse(c.date) }))
    .filter((c) => c.ms >= fromMs && c.ms <= toMs)
    .sort((a, b) => b.ms - a.ms);
  const out = [];
  for (const c of found) {
    const full = await brio.getCommunication(customerId, c.communicationId);
    const links = [...new Set(String(full?.content || '').replace(/&amp;/g, '&').match(SIGN_LINK) || [])];
    out.push({ ms: c.ms, by: c.createdBy || null, subject: c.subject, links });
  }
  return out;
}

// Briostack wants an existing contact method on every entry. Use the
// customer's "Unknown" one when they have it (where the AI follow-ups log),
// else the phone or email the message went to. Some "Unknown" methods are
// really email lists, which Briostack refuses on an SMS entry ("EMAIL_LIST
// is not allowed for SMS"), so a refused entry is retried with the phone or
// email the message actually went to.
function contactMethodFor(comms, fallbackId) {
  for (const m of comms) {
    const cm = (m.contactMethods || []).find((x) => x.contactMethodType === 'UNKNOWN' && x.contactMethodId);
    if (cm) return String(cm.contactMethodId);
  }
  return fallbackId ? String(fallbackId) : null;
}

async function logEntry(brio, customerId, comms, { subject, content, type, nowMs, fallbackId }) {
  const entry = (id) => ({
    subject,
    content,
    communicationTypeId: type,
    date: cal.easternIso(nowMs),
    ...(id ? { contactMethods: [{ contactMethodId: id }] } : {}),
  });
  const id = contactMethodFor(comms, fallbackId);
  try {
    return await brio.createCommunication(customerId, entry(id));
  } catch (err) {
    const retryId = fallbackId ? String(fallbackId) : null;
    if (!retryId || retryId === id || !/contactMethod/i.test(err.message)) throw err;
    return brio.createCommunication(customerId, entry(retryId));
  }
}

async function closeTask(brio, task, note, nowMs) {
  const description = `${task.description || task.title || ''}\n\nHandled by the AI daily routine ${cal.formatDay(nowMs)} ${cal.formatTime(nowMs)}: ${note}`.trim();
  await brio.updateTask(task.taskId, { statusId: DONE, description });
}

async function handleSystemTasks({ brio, textable, sendMail, settings, nowMs = Date.now(), dryRun = false }) {
  const results = [];
  const problems = [];
  if (!brio) return { results, problems: ["Briostack isn't connected, so Briostack's automatic tasks weren't handled."] };

  if (!textable) problems.push("Texting isn't connected (Textable credentials missing), so no texts went out for Briostack's automatic tasks.");
  const phoneFor = (c) => (textable ? textablePhone(c) : null);
  const filter = `createdBy="system" and statusId="${OPEN}"`;
  const open = (await brio.listTasks(filter)).filter((t) => TYPES.includes(t.taskTypeId) && (t.taskTypeId !== 'BILLING' || /payment failed/i.test(t.title || '')));
  const todo = open.slice(0, settings.maxTasksPerRun);
  if (open.length > todo.length) problems.push(`${open.length - todo.length} more Briostack automatic tasks were left for tomorrow (limit ${settings.maxTasksPerRun} a run).`);
  const load = customerCache(brio);
  const remindedThisRun = new Map(); // customerId -> result of today's signing text

  for (const listed of todo) {
    const customerId = String(listed.party?.partyId || listed.partyId || '');
    const r = { taskId: listed.taskId, type: listed.taskTypeId, customerId, name: fullName(listed.party) || `customer ${customerId}`, action: null, closed: false };
    results.push(r);
    try {
      if (!customerId) throw new Error('task has no customer');
      const task = await brio.getTask(listed.taskId);
      const { customer, comms } = await load(customerId);
      const already = comms.find((c) => String(c.subject || '').includes(`(task ${listed.taskId})`));
      const finish = async (note) => {
        if (dryRun) return;
        await closeTask(brio, task, note, nowMs);
        r.closed = true;
      };

      if (already) {
        r.action = 'already handled in an earlier run';
        await finish('the customer message was already sent (see Communications).');
        continue;
      }

      if (listed.taskTypeId === 'DOCUMENT_REVIEW') {
        const prior = remindedThisRun.get(customerId);
        if (prior) {
          r.action = `same text as task ${prior.taskId}`;
          await finish(`the customer was texted their signing link (logged with task ${prior.taskId}).`);
          continue;
        }
        const recent = comms.find((c) => String(c.subject || '').startsWith(`${PREFIX} Signing reminder`) && Date.parse(c.date) > nowMs - settings.remindAgainAfterDays * DAY_MS);
        if (recent) {
          r.action = `already reminded ${cal.formatDay(Date.parse(recent.date))}`;
          await finish(`the customer was already texted their signing link on ${cal.formatDay(Date.parse(recent.date))}.`);
          continue;
        }
        const emails = await signingEmails(brio, customerId, comms, { fromMs: nowMs - settings.signingExpiresDays * DAY_MS, toMs: nowMs });
        const links = [...new Set(emails.flatMap((e) => e.links))];
        const phone = phoneFor(customer);
        if (!links.length) {
          r.leftOpen = `no "Please sign" email with a signing link in the last ${settings.signingExpiresDays} days`;
          continue;
        }
        if (!phone) {
          r.leftOpen = 'no phone number that takes texts';
          continue;
        }
        const message = signingText({ name: firstName(customer), links, settings });
        r.to = formatPhone(phone.phone10);
        r.links = links.length;
        if (dryRun) {
          r.action = 'would text the signing link';
          r.message = message;
          continue;
        }
        const status = await textable.send({ to: `+1${phone.phone10}`, from: settings.textFrom, message });
        if (status !== 'sent') {
          r.leftOpen = status === 'opted_out' ? 'customer opted out of texts' : `text ${status}`;
          if (status !== 'opted_out') problems.push(`Signing reminder to ${r.name} wasn't sent: ${status}`);
          continue;
        }
        await logEntry(brio, customerId, comms, {
          subject: `${PREFIX} Signing reminder text (task ${listed.taskId})`,
          content: `Texted ${r.to} a reminder to sign (Briostack task ${listed.taskId}: ${task.description || listed.title}).\n\nMessage:\n${message}`,
          type: 'SMS',
          nowMs,
          fallbackId: phone.contactMethodId,
        });
        remindedThisRun.set(customerId, { taskId: listed.taskId });
        r.action = `texted the signing link${links.length > 1 ? `s (${links.length})` : ''}`;
        await finish(`texted the customer their signing link at ${r.to}.`);
        continue;
      }

      if (listed.taskTypeId === 'DOCUMENT_EXPIRED') {
        const doc = parseDocument(task.description);
        const createdMs = Date.parse(listed.createdDate || task.createdDate) || nowMs;
        const emails = await signingEmails(brio, customerId, comms, { fromMs: createdMs - (settings.signingExpiresDays + 10) * DAY_MS, toMs: createdMs });
        const sent = emails[emails.length - 1] ? emails.find((e) => e.ms <= createdMs - (settings.signingExpiresDays - 1) * DAY_MS) || emails[emails.length - 1] : null;
        let serviceName = null;
        if (doc?.serviceId) {
          try {
            serviceName = String((await brio.getServiceById(doc.serviceId))?.serviceCategoryName || '').trim() || null;
          } catch {
            // name is optional
          }
        }
        const what = `the service agreement${serviceName ? ` for ${serviceName}` : ''}${doc ? ` (e-signature document #${doc.documentId}, service #${doc.serviceId})` : ''}`;
        const content = sent
          ? `Customer never signed ${what}. It was emailed to them on ${longDate(sent.ms)}${sent.by && sent.by !== 'system' ? ` by ${sent.by}` : ''} and the signing link expired after ${settings.signingExpiresDays} days.`
          : `Customer never signed ${what}. The signing link expired after ${settings.signingExpiresDays} days. (The "Please sign" email wasn't found on the Communications tab, so the send date isn't known.)`;
        r.note = content;
        if (dryRun) {
          r.action = 'would log the expired agreement';
          continue;
        }
        await logEntry(brio, customerId, comms, {
          subject: `${PREFIX} Service agreement never signed (task ${listed.taskId})`,
          content,
          type: 'EMAIL_COMMUNICATION',
          nowMs,
          fallbackId: emailOf(customer)?.contactMethodId || customer?.primaryPhone?.contactMethodId,
        });
        r.action = 'logged the expired agreement';
        await finish('noted on the Communications tab that the agreement was never signed.');
        continue;
      }

      // BILLING: Auto Invoice Payment Failed.
      const bill = parseBilling(task.description);
      if (bill.invoiceId) {
        const inv = await brio.findInvoice(bill.invoiceId);
        if (inv && Number(inv.paidAmount) >= Number(inv.totalAmount) - 0.005 && Number(inv.totalAmount) > 0) {
          r.action = `invoice #${bill.invoiceId} already paid, no message`;
          if (!dryRun) {
            await logEntry(brio, customerId, comms, {
              subject: `${PREFIX} Failed payment already paid (task ${listed.taskId})`,
              content: `Auto payment for invoice #${bill.invoiceId} failed, but the invoice has since been paid, so no message was sent.`,
              type: 'EMAIL_COMMUNICATION',
              nowMs,
              fallbackId: emailOf(customer)?.contactMethodId || customer?.primaryPhone?.contactMethodId,
            });
          }
          await finish(`invoice #${bill.invoiceId} was already paid, so the customer wasn't contacted.`);
          continue;
        }
      }
      const summary = await brio.findCustomerById(customerId);
      const amountDue = summary && summary.amountDue != null ? Number(summary.amountDue) : null;
      if (amountDue != null && amountDue <= 0) {
        r.action = 'no balance due, no message';
        await finish('the customer has no balance due, so they weren\'t contacted.');
        continue;
      }
      const phone = phoneFor(customer);
      const email = emailOf(customer);
      if (!phone && !email) {
        r.leftOpen = 'no phone that takes texts and no email';
        continue;
      }
      const msg = billingMessages({ name: firstName(customer), bill, amountDue, email, settings });
      r.amount = bill.amount;
      r.amountDue = amountDue;
      if (dryRun) {
        r.action = `would ${[phone && 'text', email && 'email'].filter(Boolean).join(' and ')}`;
        r.message = msg.text;
        continue;
      }
      const sent = [];
      if (phone) {
        const status = await textable.send({ to: `+1${phone.phone10}`, from: settings.textFrom, message: msg.text });
        r.text = status;
        if (status === 'sent') {
          sent.push('texted');
          await logEntry(brio, customerId, comms, {
            subject: `${PREFIX} Failed payment text (task ${listed.taskId})`,
            content: `Texted ${formatPhone(phone.phone10)} about the failed auto payment (invoice #${bill.invoiceId}).\n\nMessage:\n${msg.text}`,
            type: 'SMS',
            nowMs,
            fallbackId: phone.contactMethodId,
          });
        } else if (status !== 'opted_out') problems.push(`Failed-payment text to ${r.name} wasn't sent: ${status}`);
      }
      if (email) {
        try {
          await sendMail({ to: email.address, subject: msg.emailSubject, bodyText: msg.emailBody, fromName: `${settings.signedAs} at Catchy Pest Solutions` });
          r.email = 'sent';
          sent.push('emailed');
          await logEntry(brio, customerId, comms, {
            subject: `${PREFIX} Failed payment email (task ${listed.taskId})`,
            content: `Emailed ${email.address} about the failed auto payment (invoice #${bill.invoiceId}).\n\nSubject: ${msg.emailSubject}\n\n${msg.emailBody}`,
            type: 'EMAIL_COMMUNICATION',
            nowMs,
            fallbackId: email.contactMethodId,
          });
        } catch (err) {
          r.email = `failed: ${err.message}`;
          problems.push(`Failed-payment email to ${r.name} wasn't sent: ${err.message}`);
        }
      }
      if (!sent.length) {
        r.leftOpen = `couldn't reach the customer (text: ${r.text || 'no number'}, email: ${r.email || 'no address'})`;
        continue;
      }
      r.action = sent.join(' and ');
      await finish(`${sent.join(' and ')} the customer to call the office or update their card in the customer portal.`);
    } catch (err) {
      r.error = err.message;
      problems.push(`Briostack automatic task ${listed.taskId} (${r.type}, ${r.name}) wasn't finished: ${err.message}`);
    }
  }
  return { results, problems };
}

// Gmail sender: branded email as office@ (same template as the new-customer
// follow-up).
function createMailer({ senderEmail }) {
  const google = require('../../lead-followup/lib/google');
  const { render } = require('../../lead-followup/lib/template');
  const { emailBlocks } = require('../../lead-followup/lib/emailBlocks');
  const company = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'lead-followup', 'config.json'), 'utf8')).company;
  const logo = fs.readFileSync(path.join(__dirname, '..', '..', 'lead-followup', 'assets', 'logo-email.png'));
  return async ({ to, subject, bodyText, fromName }) => {
    const html = render('email.html', {
      subject,
      logoCid: 'catchy-logo',
      blocks: emailBlocks(bodyText, false),
      company,
      officePhone: '(828) 263-4804',
      officePhoneDigits: '+18282634804',
    });
    return google.sendMail({
      fromName,
      fromEmail: senderEmail,
      to,
      subject,
      text: bodyText,
      html,
      inline: [{ cid: 'catchy-logo', filename: 'catchy-pest-solutions.png', mimeType: 'image/png', data: logo }],
    });
  };
}

// The section for Daniel's report.
function systemTaskLines(st) {
  if (!st) return [];
  const L = ['🗂️ *Briostack automatic tasks* _(signature reminders, expired agreements, failed payments)_'];
  if (!st.results.length) {
    L.push('• None open today.');
    L.push('');
    return L;
  }
  const label = { DOCUMENT_REVIEW: '✍️ Unsigned', DOCUMENT_EXPIRED: '📄 Expired', BILLING: '💳 Payment failed' };
  for (const r of st.results) {
    const extra = r.type === 'BILLING' && r.amount != null ? ` ${money(r.amount)}${r.amountDue != null && r.amountDue > r.amount + 0.005 ? ` (owes ${money(r.amountDue)})` : ''}` : '';
    if (r.error) L.push(`• ⚠️ ${label[r.type]}: ${r.name}${extra} — failed, task left open: ${r.error}`);
    else if (r.leftOpen) L.push(`• ⚠️ ${label[r.type]}: ${r.name}${extra} — left open for the office: ${r.leftOpen}`);
    else L.push(`• ${label[r.type]}: ${r.name}${extra} — ${r.action}${r.closed ? ', closed' : ''}`);
  }
  L.push('');
  return L;
}

async function main() {
  try {
    process.loadEnvFile(path.join(__dirname, '..', '..', '..', '.env'));
  } catch {
    // routine environment
  }
  const config = require('./config');
  const { createBriostack } = require('../../lead-followup/lib/briostack');
  const { createTextableClient, textableCredentials } = require('./textable');
  const dryRun = process.argv.includes('--dry-run');
  const creds = textableCredentials(process.env);
  const out = await handleSystemTasks({
    brio: createBriostack(),
    textable: creds ? createTextableClient(creds) : null,
    sendMail: createMailer(config.systemTasks),
    settings: config.systemTasks,
    dryRun,
  });
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}

if (require.main === module) {
  main().catch((err) => {
    process.stdout.write(JSON.stringify({ error: err.message }) + '\n');
    process.exit(1);
  });
}

module.exports = { handleSystemTasks, systemTaskLines, createMailer, parseDocument, parseBilling, signingText, billingMessages, textablePhone };
