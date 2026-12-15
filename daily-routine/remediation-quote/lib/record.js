// The quote record: everything about one quote the rep sent from the app,
// saved as RQ-<customer>-<mmdd>-<xxxx>.json in Drive "Remediation Quotes"
// (see lib/drive.js). Pure functions only (no network), so tests cover them:
//   buildRecord   submission + Briostack facts -> record (prices recomputed;
//                 refuses if they differ from what the rep showed)
//   checkWords    the routine's customer-facing sentences (words.json)
//   messages      the customer's text and email, the rep's Slack DM
//   soldPlan      what "Customer said yes" writes to Briostack
//   sheetRow      the row in the Remediation Quotes sheet
'use strict';

const cal = require('../../src/callReview/calendar');
const P = require('./pricing');
const scope = require('./scope');

const $ = (n) => P.dollars(n);

function quoteIdFor(customerId, draftId, sentDate) {
  return `RQ-${customerId}-${sentDate.slice(5, 7)}${sentDate.slice(8, 10)}-${String(draftId).slice(0, 4).toUpperCase()}`;
}

// Active plans that cover a checklist item (termites on TermiteShield, ...).
function coveredBy(item, plans, config) {
  for (const key of item.coveredBy || []) {
    const cp = config.coveredPlans[key];
    if (cp && plans.some((p) => cp.match.some((m) => p.toLowerCase().includes(m)))) return cp.name;
  }
  return null;
}

// submission: what relay/Code.gs saved (the page's quote object + rep).
// customer: { customerId, name, first, email, phones[], address, plans[] }.
// files: { photos: { <fileId>: { name } }, memoId }.
function buildRecord({ submission, config, customer, now = Date.now() }) {
  const rep = config.reps.find((r) => r.id === submission.rep);
  if (!rep) throw new Error(`unknown rep ${submission.rep}`);
  const book = config.pricing;
  const shown = submission.shown || {};
  if (shown.version !== book.version) throw new Error(`the app used price book ${shown.version}, the routine has ${book.version}: rebuild and repaste the WordPress page (build.js)`);
  const inputs = submission.inputs || {};
  const q = P.quote(inputs, book, { creditAvailable: shown.creditAvailable || 0, scopes: rep.scopes });
  if (!q.ok) throw new Error(`the quote doesn't add up: ${q.errors.join(' ')}`);
  for (const k of P.OPTIONS) {
    if (q.options[k].total !== shown[k]) throw new Error(`${k} came to ${$(q.options[k].total)} here but the rep showed ${$(shown[k])}`);
  }
  const sentDate = cal.toEastern(now).date;
  const checklist = (submission.checklist || []).map((c) => {
    const item = config.checklist.find((x) => x.key === c.key) || { key: c.key, label: c.key };
    const covered = c.status === 'problem' ? coveredBy(item, customer.plans || [], config) : null;
    return {
      key: c.key,
      label: item.label,
      area: item.area,
      scope: item.scope,
      status: c.status,
      note: String(c.note || '').trim(),
      reading: c.reading ? Number(c.reading) : null,
      photos: (c.photos || []).filter(Boolean),
      coveredBy: covered,
      outOfScope: c.status === 'problem' ? item.outOfScope || null : null,
    };
  });
  return {
    quoteId: quoteIdFor(customer.customerId, submission.draftId, sentDate),
    draftId: submission.draftId,
    status: 'sent',
    test: !!config.testMode,
    sentDate,
    validUntil: cal.addDays(sentDate, config.quoteDays),
    rep: { id: rep.id, name: rep.name, first: rep.first, employeeId: rep.employeeId, slack: rep.slack },
    customer: {
      customerId: String(customer.customerId),
      name: customer.name,
      first: customer.first,
      address: customer.address,
      plans: customer.plans || [],
    },
    serviceId: submission.serviceId || customer.serviceId || null,
    appointmentId: submission.appointmentId || null,
    homeownerHome: submission.home,
    scopes: q.scopes,
    metrics: q.metrics,
    options: q.options,
    priceBook: book.version,
    creditAvailable: shown.creditAvailable || 0,
    inputs: { encapsulation: inputs.encapsulation, exclusion: inputs.exclusion, ladder: inputs.ladder, hazards: inputs.hazards || [] },
    checklist,
    notes: String(submission.notes || '').trim(),
    memo: submission.memo?.id ? { fileId: submission.memo.id, seconds: submission.memo.seconds } : null,
    started: submission.started,
    submitted: submission.submitted,
    calls: config.callDays.map((d) => cal.addDays(sentDate, d)),
  };
}

const problems = (record) => record.checklist.filter((c) => c.status === 'problem');

// words.json from the routine: { summary, findings: { <key>: sentence } }.
// Plain, kind and factual: no prices, no promises, no scare words.
const BANNED = [/\$\d/, /\bAI\b/, /\bClaude\b/, /\bguarantee/i, /\bsafe\b/i, /non-?toxic/i, /\bdeadly\b/i, /\bdanger/i, /\bfree\b/i, /\bdiscount/i, /one-way door/i, /\bdoor sweep/i];
function checkWords(words, record) {
  const errors = [];
  const text = (s) => String(s || '').trim();
  const summary = text(words?.summary);
  if (summary.length < 40 || summary.length > 600) errors.push('summary: 40 to 600 characters');
  const findings = words?.findings || {};
  for (const p of problems(record)) {
    const s = text(findings[p.key]);
    if (!s) errors.push(`findings.${p.key}: missing`);
    else if (s.length > 300) errors.push(`findings.${p.key}: over 300 characters`);
  }
  for (const k of Object.keys(findings)) if (!problems(record).some((p) => p.key === k)) errors.push(`findings.${k}: not a problem the rep marked`);
  const all = [summary, ...Object.values(findings).map(text)].join('\n');
  for (const re of BANNED) if (re.test(all)) errors.push(`don't use ${re}`);
  return errors;
}

// The customer's text, email and the rep's DM. links: { pdf, memo }.
function messages(record, links, config) {
  const first = record.customer.first || 'there';
  const c = record.options.complete;
  const e = record.options.essential;
  const what = record.scopes.map((s) => (s === 'encapsulation' ? 'crawl space encapsulation' : 'exclusion')).join(' and ');
  const text = [
    `Hi ${first}, this is ${record.rep.first} with Catchy Pest Solutions. Here's your ${what} quote from today's visit: ${links.pdf}`,
    links.memo ? `I also recorded a quick voice memo about what I found: ${links.memo}` : null,
    `Two options: Complete Protection ${$(c.total)} or Essential Protection ${$(e.total)}, both with a ${c.warranty.years}-year warranty. I'll give you a call to go over it. Questions? Call or text ${config.officePhone}.`,
  ].filter(Boolean).join('\n\n');
  const subject = `Your ${what} quote from Catchy Pest Solutions`;
  const email = {
    subject,
    paragraphs: [
      `Hi ${first},`,
      `Thank you for having ${record.rep.first} out today. Your quote is attached, with the photos from the visit.`,
      links.memo ? `${record.rep.first} also recorded a short voice memo about the visit: ${links.memo}` : null,
      `You have two options: Complete Protection at ${$(c.total)} (what we recommend) or Essential Protection at ${$(e.total)}. Both include a ${c.warranty.years}-year warranty${c.payments.some((p) => p.key === 'monthly') ? ', and you can pay when the work is done or on our monthly plan' : ''}. The quote is good through ${fmtDate(record.validUntil)}.`,
      `${record.rep.first} will call you to go over it. If you have questions before then, reply to this email or call or text us at ${config.officePhone}.`,
      'Catchy Pest Solutions',
    ].filter(Boolean),
  };
  const callDays = record.calls.map((d, i) => `${i === 0 ? 'today' : fmtDate(d)}`).join(', ');
  const slack = [
    `*Quote sent: ${record.customer.name}* (#${record.customer.customerId}) ${record.quoteId}`,
    `Complete ${$(c.total)} · Essential ${$(e.total)}${c.credit ? ` (with a ${$(c.credit)} credit)` : ''}`,
    `PDF: ${links.pdf}`,
    `Call them: ${callDays}. When they say yes, open the quote app and tap "Customer said yes".`,
  ].join('\n');
  return { text, email, slack };
}

function fmtDate(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

// "Customer said yes": the work order, the crew-day appointments and the
// office task. Appointments are unassigned (the office drags them onto the
// schedule), one per crew day, from the scope's start date (encapsulation
// jobs from March 1, 2027), on business days. The price goes on the last
// day (the job is invoiced when it's done); the deposit is collected first.
function soldPlan(record, optionKey, planKey, config, { today, soldBy }) {
  const o = record.options[optionKey];
  if (!o) throw new Error(`no ${optionKey} option on ${record.quoteId}`);
  const plan = o.payments.find((p) => p.key === planKey);
  if (!plan) throw new Error(`${planKey} isn't offered on a ${$(o.total)} job`);
  const b = config.briostack;
  let start = cal.nextBusinessDay(today);
  for (const s of record.scopes) if (b.jobsFrom[s] > start) start = b.jobsFrom[s];
  while (!cal.isBusinessDay(start)) start = cal.addDays(start, 1);
  const days = Object.values(o.crewDays).reduce((a, n) => a + n, 0);
  const appointments = [];
  let d = start;
  for (let i = 0; i < days; i++) {
    appointments.push({ date: d, price: i === days - 1 ? o.total : 0, day: i + 1, of: days });
    d = cal.addDays(d, 1);
    while (!cal.isBusinessDay(d)) d = cal.addDays(d, 1);
  }
  const instructions = scope.workOrder(record, optionKey, planKey, { soldDate: today, soldBy });
  const deposit = plan.deposit;
  const task = {
    title: `Remediation job sold: ${record.customer.name}, ${o.name} ${$(o.total)}`.slice(0, 100),
    description: [
      `${soldBy} sold ${o.name} (${record.quoteId}) for ${$(o.total)}. ${scope.paymentLine(o, planKey)}.`,
      deposit ? `Collect the ${$(deposit)} deposit (card and checking account on file for the monthly plan), then schedule the ${days} crew day(s): they're unassigned from ${start}.` : `No deposit (under $1,000). Schedule the ${days} crew day(s): they're unassigned from ${start}.`,
      'The rep sends the agreement from the tech app for the customer to sign. The crew work order is below and on the Documents tab (technicians only).',
    ].join('\n'),
  };
  return { option: o, plan, instructions, appointments, start, days, deposit, task };
}

function sheetRow(record) {
  const e = record.options.essential;
  const c = record.options.complete;
  return {
    'Quote ID': record.quoteId,
    Sent: record.sentDate,
    Rep: record.rep.name,
    'Customer ID': record.customer.customerId,
    Customer: record.customer.name,
    Address: record.customer.address,
    Scopes: record.scopes.join(' + '),
    Essential: e.total,
    Complete: c.total,
    Credit: c.credit,
    Problems: problems(record).map((p) => p.label).join('; '),
    'Call 1': record.calls[0],
    'Call 2': record.calls[1],
    'Call 3': record.calls[2],
    'Good through': record.validUntil,
    Status: record.status,
    'Sold option': record.sold ? record.options[record.sold.option].name : '',
    'Sold price': record.sold ? record.options[record.sold.option].total : '',
    'Sold date': record.sold ? record.sold.date : '',
    Test: record.test ? 'yes' : '',
  };
}

module.exports = { quoteIdFor, coveredBy, buildRecord, problems, checkWords, messages, soldPlan, sheetRow, fmtDate, BANNED };
