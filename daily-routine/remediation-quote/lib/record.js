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
  const q = P.quote(inputs, book, { creditAvailable: shown.creditAvailable || 0, scopes: rep.scopes, plans: customer.plans || [] });
  if (!q.ok) throw new Error(`the quote doesn't add up: ${q.errors.join(' ')}`);
  for (const k of P.OPTIONS) {
    if (q.options[k].total !== shown[k]) throw new Error(`${k} came to ${$(q.options[k].total)} here but the rep showed ${$(shown[k])}`);
  }
  // Core plans: the same plans at the same prices the rep showed.
  const shownPlans = (shown.plans || []).map((p) => `${p.key} ${p.initial}+${p.every4Weeks}`).join(', ');
  const ourPlans = q.core.plans.map((p) => `${p.key} ${p.initial}+${p.every4Weeks}`).join(', ');
  if (shownPlans !== ourPlans) throw new Error(`the core plans came to "${ourPlans || 'none'}" here but the rep showed "${shownPlans || 'none'}" (their active plans may have changed)`);
  const sentDate = cal.toEastern(now).date;
  const checklist = (submission.checklist || []).map((c) => {
    const item = config.checklist.find((x) => x.key === c.key) || { key: c.key, label: c.key };
    const covered = c.status === 'problem' ? coveredBy(item, customer.plans || [], config) : null;
    return {
      key: c.key,
      label: item.label,
      area: item.area,
      scope: item.scope,
      plan: item.plan || null,
      status: c.status,
      note: String(c.note || '').trim(),
      reading: c.reading ? Number(c.reading) : null,
      photos: (c.photos || []).filter(Boolean),
      coveredBy: covered,
      outOfScope: c.status === 'problem' ? item.outOfScope || null : null,
    };
  });
  // Guard rail (Daniel, Dec 18): every service and core plan on the quote
  // has a problem marked for it (with a photo) or the customer asked for it
  // (both boxes ticked). The app checks this first; this is the backstop.
  const answers = Object.fromEntries((submission.checklist || []).map((c) => [c.key, { status: c.status, photos: (c.photos || []).filter(Boolean) }]));
  const why = P.quoteReasons(inputs, answers, submission.asked || {}, config.checklist, { scopes: rep.scopes, plans: q.core.plans.map((p) => p.key) });
  if (why.missing.length) throw new Error(`nothing was marked for ${andList(why.missing.map((k) => reasonName(k, q)))} and the rep didn't confirm the customer asked for it: a rep quotes only what they found or what the customer asked for`);
  // Accepted on site (the rep showed the customer the quote on the phone
  // and they picked an option and a payment plan): send.js hands it to
  // sold.js right after the quote goes out.
  let accepted = null;
  const a = submission.accepted;
  if (a && P.OPTIONS.includes(a.option)) {
    const plan = q.options[a.option].payments.find((p) => p.key === a.plan);
    if (!plan) throw new Error(`the customer picked ${a.plan} payments, which aren't offered on ${$(q.options[a.option].total)}`);
    const plans = (Array.isArray(a.plans) ? a.plans : []).filter((k) => q.core.plans.some((p) => p.key === k));
    accepted = { option: a.option, plan: a.plan, plans, at: a.at || submission.submitted || null, signature: null };
    // Signed with a finger on the rep's phone: the PDF becomes the signed
    // agreement (with the notice of cancellation), and the office doesn't
    // send an e-signature.
    const sig = a.signature;
    if (sig && sig.fileId) {
      const name = String(sig.name || '').trim().slice(0, 80);
      if (!name) throw new Error('the signature has no name');
      const signedAt = sig.signedAt && !Number.isNaN(Date.parse(sig.signedAt)) ? sig.signedAt : submission.submitted;
      const signedDate = cal.toEastern(Date.parse(signedAt)).date;
      accepted.signature = { fileId: String(sig.fileId), name, signedAt, signedDate, cancelBy: cancelDeadline(signedDate) };
    }
  }
  return {
    quoteId: quoteIdFor(customer.customerId, submission.draftId, sentDate),
    accepted,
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
    core: { plans: q.core.plans },
    priceBook: book.version,
    creditAvailable: shown.creditAvailable || 0,
    inputs: { encapsulation: inputs.encapsulation, exclusion: inputs.exclusion, bat: inputs.bat, attic: inputs.attic, core: inputs.core, ladder: inputs.ladder, hazards: inputs.hazards || [] },
    checklist,
    reasons: why.reasons,
    notes: String(submission.notes || '').trim(),
    memo: submission.memo?.id ? { fileId: submission.memo.id, seconds: submission.memo.seconds } : null,
    started: submission.started,
    submitted: submission.submitted,
    calls: followUpDays(sentDate, config.callDays),
  };
}

// The follow-up days after sending: day 0 is the send day (call on site);
// each later one is the first business day at least that many days out,
// when the rep's morning route DM reminds them.
function followUpDays(sentDate, days) {
  return days.map((n) => {
    if (!n) return sentDate;
    let d = cal.addDays(sentDate, n);
    while (!cal.isBusinessDay(d)) d = cal.addDays(d, 1);
    return d;
  });
}

// The buyer may cancel until midnight of the third business day after the
// sale (FTC Cooling-Off Rule, NC home solicitation sales). Counted on
// weekdays without holidays, which is never earlier than the rule's own
// count (it also counts Saturdays).
function cancelDeadline(ymd) {
  let d = ymd;
  for (let i = 0; i < 3; i++) {
    d = cal.addDays(d, 1);
    while (!cal.isBusinessDay(d)) d = cal.addDays(d, 1);
  }
  return d;
}

const problems = (record) => record.checklist.filter((c) => c.status === 'problem');

// words.json from the routine: { summary, findings: { <key>: sentence },
// circles?: { <photo ID>: [{ x, y, r }] } }.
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
  // Red circles (optional): { <photo ID>: [{ x, y, r }] }, only on a
  // problem's own photos, only where the problem is plain to see.
  const circles = words?.circles || {};
  if (typeof circles !== 'object' || Array.isArray(circles)) errors.push('circles: an object of photo ID -> circles');
  else {
    const problemPhotos = new Set(problems(record).flatMap((p) => p.photos));
    for (const [id, list] of Object.entries(circles)) {
      if (!problemPhotos.has(id)) errors.push(`circles.${id}: not a photo of a problem the rep marked`);
      if (!Array.isArray(list) || list.length < 1 || list.length > 2) { errors.push(`circles.${id}: one or two circles`); continue; }
      for (const c of list) {
        const ok = c && [c.x, c.y, c.r].every((v) => typeof v === 'number' && Number.isFinite(v)) && c.x >= 0 && c.x <= 1 && c.y >= 0 && c.y <= 1 && c.r >= 0.04 && c.r <= 0.45;
        if (!ok) errors.push(`circles.${id}: x and y from 0 to 1, r from 0.04 to 0.45`);
      }
    }
  }
  const all = [summary, ...Object.values(findings).map(text)].join('\n');
  for (const re of BANNED) if (re.test(all)) errors.push(`don't use ${re}`);
  return errors;
}

// The customer's text, email and the rep's DM. links: { pdf, memo }.
function messages(record, links, config) {
  const first = record.customer.first || 'there';
  const c = record.options.complete;
  const e = record.options.essential;
  const what = scopeWords(record.scopes);
  const yes = record.accepted ? record.options[record.accepted.option] : null;
  if (yes) return acceptedMessages(record, links, config, { first, what, yes });
  const quotedPlans = record.core?.plans || [];
  const planNames = andList(quotedPlans.map((p) => p.name));
  const text = [
    `Hi ${first}, this is ${record.rep.first} with Catchy Pest Solutions. Here's ${allAsked(record) ? `the ${what} quote you asked for` : `your ${what} quote`} from today's visit: ${links.pdf}`,
    links.memo ? `I also recorded a quick voice memo about what I found: ${links.memo}` : null,
    `Two options: Complete Protection ${$(c.total)} or Essential Protection ${$(e.total)}, both with a ${c.warranty.years}-year warranty.${quotedPlans.length ? ` It also has pricing for ${planNames}, if you'd like to add ${quotedPlans.length > 1 ? 'them' : 'it'}.` : ''} I'll check in with you in a few days to answer any questions. Questions sooner? Call or text ${config.officePhone}.`,
  ].filter(Boolean).join('\n\n');
  const subject = `Your ${what} quote from Catchy Pest Solutions`;
  const email = {
    subject,
    paragraphs: [
      `Hi ${first},`,
      `Thank you for having ${record.rep.first} out today. ${allAsked(record) ? 'The quote you asked for is attached' : 'Your quote is attached'}, with the photos from the visit.`,
      links.memo ? `${record.rep.first} also recorded a short voice memo about the visit: ${links.memo}` : null,
      `You have two options: Complete Protection at ${$(c.total)} (what we recommend) or Essential Protection at ${$(e.total)}. Both include a ${c.warranty.years}-year warranty${c.payments.some((p) => p.key === 'monthly') ? ', and you can pay when the work is done or on our monthly plan' : ''}. The quote is good through ${fmtDate(record.validUntil)}.`,
      quotedPlans.length ? `The quote also has pricing for ${andList(quotedPlans.map(planPhrase))}, if you'd like to add ${quotedPlans.length > 1 ? 'them' : 'it'}.` : null,
      `${record.rep.first} will check in with you in a few days to go over it. If you have questions before then, reply to this email or call or text us at ${config.officePhone}.`,
      termsLine(config),
      'Catchy Pest Solutions',
    ].filter(Boolean),
  };
  const reminders = record.calls.slice(1).map(fmtDate);
  const slack = [
    `*Quote sent: ${record.customer.name}* (#${record.customer.customerId}) ${record.quoteId}`,
    `Complete ${$(c.total)} · Essential ${$(e.total)}${c.credit ? ` (with a ${$(c.credit)} credit)` : ''}`,
    quotedPlans.length ? `Plans quoted too: ${quotedPlans.map((p) => `${p.short} ${$(p.initial)} + ${$(p.every4Weeks)}/4 wk`).join(', ')}` : null,
    `PDF: ${links.pdf}`,
    `If you have time, call them now while you're on site. ${reminders.length ? `We'll remind you ${reminders.join(' and ')} in your route DM to follow up and get it confirmed. ` : ''}Answer their questions; when they say yes, open the quote app and tap "Customer said yes". The office confirms the day and takes payment.`,
  ].filter(Boolean).join('\n');
  return { text, email, slack };
}

const SCOPE_WORDS = { encapsulation: 'crawl space encapsulation', exclusion: 'exclusion', bat: 'bat removal and exclusion', attic: 'attic insulation' };
// A service or plan key in words, for the guard rail's messages.
function reasonName(key, q) {
  const plan = (q.core?.plans || []).find((p) => p.key === key);
  return plan ? plan.name : SCOPE_WORDS[key] || key;
}
// The services and plans the customer asked for (nothing found for them).
const askedFor = (record, q = record) => Object.keys(record.reasons || {}).filter((k) => record.reasons[k] === 'asked').map((k) => reasonName(k, q));
// Every service on the quote was asked for: the text says so, so the
// customer is the second check.
const allAsked = (record) => {
  const r = Object.values(record.reasons || {}).filter((x) => x !== 'bat job');
  return r.length > 0 ? r.every((x) => x === 'asked') : false;
};
// The services in words; a bat job's exclusion is part of "bat removal and exclusion".
const scopeWords = (scopes) => {
  const list = scopes.filter((s) => !(s === 'exclusion' && scopes.includes('bat')));
  return andList(list.map((s) => (list.length > 1 && s === 'bat' ? 'bat removal' : SCOPE_WORDS[s] || s)));
};
function andList(items) {
  if (items.length < 2) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}
const termsLine = (config) => (config.scopeOfWork ? `The quote spells out what each service covers and what it doesn't. Our Terms and Conditions also apply: ${config.scopeOfWork.termsUrl}` : null);
const planPhrase = (p) => `${p.name} (${$(p.initial)} to start, then ${$(p.every4Weeks)} every 4 weeks)`;

function fmtDate(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

// "Customer said yes": the work order, the crew-day appointments and the
// office task. Appointments are unassigned (the office drags them onto the
// schedule), one per crew day, from the scope's start date (encapsulation
// jobs from March 1, 2027), on business days. The price goes on the first
// day (Daniel, Dec 16: "invoice when the work is started, day 1"); the
// deposit is collected before that.
// The customer said yes on site: a thank-you with their copy, no sales talk.
function acceptedMessages(record, links, config, { first, what, yes }) {
  const plan = yes.payments.find((p) => p.key === record.accepted.plan);
  const signed = !!record.accepted.signature;
  const added = scope.soldPlans(record);
  const addedText = added.length ? ` and adding ${andList(added.map((p) => p.name))}` : '';
  const deposit = plan.deposit ? ` Our office will call you about the ${$(plan.deposit)} deposit and to set your start date.` : ' Our office will call you to set your start date.';
  const text = [
    `Hi ${first}, this is ${record.rep.first} with Catchy Pest Solutions. Thank you for choosing ${yes.name} for your ${what}${addedText}! Here's your ${signed ? 'signed agreement' : 'copy of the quote'}: ${links.pdf}`,
    links.memo ? `I also recorded a quick voice memo about what I found: ${links.memo}` : null,
    `${deposit.trim()} Questions? Call or text ${config.officePhone}.`,
  ].filter(Boolean).join('\n\n');
  const email = {
    subject: `Your ${signed ? 'signed agreement' : what} with Catchy Pest Solutions`,
    paragraphs: [
      `Hi ${first},`,
      `Thank you for choosing ${yes.name} (${$(yes.total)}, with a ${yes.warranty.years}-year warranty). ${signed ? `Your signed agreement is attached, with the photos from the visit and the notice of cancellation (you can cancel through ${fmtDate(record.accepted.signature.cancelBy)}).` : 'Your copy of the quote is attached, with the photos from the visit.'}`,
      links.memo ? `${record.rep.first} also recorded a short voice memo about the visit: ${links.memo}` : null,
      added.length ? `You're also adding ${andList(added.map(planPhrase))}. You'll get ${added.length > 1 ? 'their' : 'its'} 12-month plan agreement to sign electronically, and our office will set up your first visit.` : null,
      `${deposit.trim()}${signed ? '' : ' You\'ll also get the service agreement to sign electronically.'}`,
      `If you have questions, reply to this email or call or text us at ${config.officePhone}.`,
      termsLine(config),
      'Catchy Pest Solutions',
    ].filter(Boolean),
  };
  const slack = [
    `*Sold on site: ${record.customer.name}* (#${record.customer.customerId}) ${record.quoteId}`,
    `${yes.name} ${$(yes.total)}, ${plan.label.toLowerCase()}.${added.length ? ` Plus ${added.map((p) => `${p.short} ${$(p.initial)} + ${$(p.every4Weeks)}/4 wk`).join(', ')}.` : ''} The job, work order and office task are set up next.`,
    `PDF: ${links.pdf}`,
    signed ? `Signed on site by ${record.accepted.signature.name}. Nothing else to send, no follow-up calls.` : 'Not signed yet: the office sends the agreement for e-signature. No follow-up calls needed.',
  ].join('\n');
  return { text, email, slack };
}

function soldPlan(record, optionKey, planKey, config, { today, soldBy }) {
  const o = record.options[optionKey];
  if (!o) throw new Error(`no ${optionKey} option on ${record.quoteId}`);
  const plan = o.payments.find((p) => p.key === planKey);
  if (!plan) throw new Error(`${planKey} isn't offered on a ${$(o.total)} job`);
  const b = config.briostack;
  let start = cal.nextBusinessDay(today);
  for (const s of record.scopes) if (b.jobsFrom[s] > start) start = b.jobsFrom[s];
  const signedSig = record.accepted?.option === optionKey ? record.accepted.signature : null;
  if (signedSig) {
    const afterCancel = cal.nextBusinessDay(signedSig.cancelBy);
    if (afterCancel > start) start = afterCancel;
  }
  while (!cal.isBusinessDay(start)) start = cal.addDays(start, 1);
  const days = Object.values(o.crewDays).reduce((a, n) => a + n, 0);
  const appointments = [];
  let d = start;
  for (let i = 0; i < days; i++) {
    appointments.push({ date: d, price: i === 0 ? o.total : 0, day: i + 1, of: days });
    d = cal.addDays(d, 1);
    while (!cal.isBusinessDay(d)) d = cal.addDays(d, 1);
  }
  // Bat jobs: the return visit about 2 weeks after the last crew day (May
  // through July, a tube visit from August 1 first: young bats can't fly).
  const batVisits = [];
  if (record.scopes.includes('bat')) {
    const bk = config.pricing.bat;
    const biz = (x) => { while (!cal.isBusinessDay(x)) x = cal.addDays(x, 1); return x; };
    let after = appointments[appointments.length - 1].date;
    if (scope.inPupSeason(start, bk.pupSeason)) {
      const tubes = biz(`${start.slice(0, 4)}-${bk.pupSeason.tubesAfter}`);
      batVisits.push({ date: tubes, price: 0, visit: 'bat tubes', hours: b.batVisitHours });
      after = tubes;
    }
    batVisits.push({ date: biz(cal.addDays(after, bk.returnAfterDays)), price: 0, visit: 'bat return', hours: b.batVisitHours });
    appointments.push(...batVisits);
  }
  const instructions = scope.workOrder(record, optionKey, planKey, { soldDate: today, soldBy, start, pupSeason: config.pricing.bat?.pupSeason });
  const deposit = plan.deposit;
  const sig = record.accepted?.option === optionKey ? record.accepted.signature : null;
  const task = {
    title: `Remediation job sold: ${record.customer.name}, ${o.name} ${$(o.total)}${scope.soldPlans(record).length ? ' + plans' : ''}`.slice(0, 100),
    description: [
      `${soldBy} sold ${o.name} (${record.quoteId}) for ${$(o.total)}. ${scope.paymentLine(o, planKey)}.${askedFor(record).length ? ` The customer asked for ${andList(askedFor(record))} (nothing was found for it on the visit).` : ''}`,
      sig
        ? `1. Agreement: SIGNED ON SITE by ${sig.name} on ${fmtDate(sig.signedDate)}. The signed agreement (with the notice of cancellation) is on the Documents tab ("Signed agreement ${record.quoteId}"). No e-signature needed. They can cancel through ${fmtDate(sig.cancelBy)}, so no work before ${fmtDate(cal.nextBusinessDay(sig.cancelBy))}.`
        : `1. Agreement: send the service agreement for e-signature now, with ${o.name}, ${$(o.total)}, ${planKey === 'monthly' ? 'the monthly plan' : 'payment when done'} (${scope.paymentLine(o, planKey)}) and the ${o.warranty.years}-year warranty (renews at ${$(o.warranty.annualFee)} a year after). The quote PDF on the Documents tab has the full scope. They can cancel within 3 business days of signing: no work before then.`,
      deposit ? `2. Collect the ${$(deposit)} deposit (card and checking account on file for the monthly plan).` : '2. No deposit (under $1,000).',
      `3. Schedule the ${days} crew day(s): they're unassigned from ${start}.${batVisits.length ? ` Bats: ${batVisits.map((v) => `${v.visit === 'bat tubes' ? 'the tube visit (young bats can\'t fly until August)' : 'the return visit (take the tubes down, seal those spots)'} on ${v.date}`).join(', then ')}, also unassigned.` : ''}`,
      ...scope.soldPlans(record).map((p, i) => `${4 + i}. Add ${p.name}${p.variantLabel ? ` (${p.variantLabel})` : ''}${p.added ? ', no contract' : ' on a 12-month agreement'}: ${$(p.initial)} to start (first 3 months), then ${$(p.every4Weeks)} every 4 weeks from month 4${p.added ? ` (multi-plan price, 40% off the ${$(p.noContract)} no-contract fee)` : ''}. Send its plan agreement for e-signature (the remediation agreement doesn't cover it) and schedule the first visit.`),
      `The crew's full work order is a technicians-only PDF on the Documents tab ("Work order ${record.quoteId}"), and each crew day it goes to the assigned tech in their morning Slack route message. Nothing to copy.`,
    ].join('\n'),
  };
  return { option: o, plan, instructions, appointments, start, days, deposit, task, batVisits };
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
    'Plans quoted': (record.core?.plans || []).map((p) => `${p.short} ${$(p.initial)}+${$(p.every4Weeks)}`).join('; '),
    'Plans sold': record.sold ? scope.soldPlans(record).map((p) => p.short).join('; ') : '',
    'Customer asked': askedFor(record).join('; '),
  };
}

module.exports = { askedFor, cancelDeadline, followUpDays, quoteIdFor, coveredBy, buildRecord, problems, checkWords, messages, soldPlan, sheetRow, fmtDate, BANNED };
