// Pure decision logic for the cancel form: which plans a customer can
// cancel, the $50 early-cancel fee, the page data (snapshot), the link text,
// and what the finished form turns into (Steve's task, the Communications
// note, the Slack alert). No network calls here; tested in test/.
//
// Briostack facts this relies on (live API, Dec 7, 2026):
// - Services: initialAmount is the list price and initialDiscount the
//   discount (Signature $397 - $50 = $347, the 12-month price).
//   serviceContract { contractTime, contractTimeUnits, contractExpires }.
//   invoiceScheduledAmount is the recurring charge (regularAmount is often 0).
// - Briostack's own cancelFee field is wrong for some no-contract customers
//   (19706, 19750, 19771, 19796, 19803 all had $50 but paid the no-contract
//   price), so it isn't used. The signed agreements say the fee is "$50 or
//   the amount of any initial service discount", only in the first 12
//   months, and closure only applies when all services at the property end.
const cal = require('../../src/callReview/calendar');

const OPEN = 'ORDER_REQMNT_CREATED';
const DONE = 'ORDER_REQMNT_COMPLETED';
const PREFIX = '[AI TASK]';

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const lower = (s) => clean(s).toLowerCase();
const money = (n) => `$${Number(n).toFixed(2).replace(/\.00$/, '')}`;

function planKey(categoryName) {
  const n = lower(categoryName);
  if (n.includes('signature')) return 'signature';
  if (n.includes('critter')) return 'critter';
  if (n.includes('termite')) return 'termite';
  if (n.includes('catchy club')) return 'club';
  if (n.includes('mosquito')) return 'mosquito';
  return 'other';
}

const isCompanion = (s, config) => config.companionCategories.some((p) => lower(s.serviceCategoryName).startsWith(p));
const isNotPlan = (s, config) => config.notPlanCategories.some((p) => lower(s.serviceCategoryName).startsWith(p));

// Active plans the customer can cancel on the page: active, not a quote or
// one-time service, not the trapping service that comes with Critter Control.
function cancellablePlans(services, config) {
  return (services || []).filter((s) => s.statusId === 'CSC_ACTIVE' && !isCompanion(s, config) && !isNotPlan(s, config));
}

const monthlyOf = (s) => Number(s.invoiceScheduledAmount) || Number(s.regularAmount) || null;

// The $50 early-cancel fee, shown only when everything clearly says so
// (Daniel, Dec 7: "if anything is unclear, don't charge it"; always $50,
// never the bigger discount). Returns { fee, reason }.
function earlyCancelFee(service, allServices, config, todayYmd) {
  const others = cancellablePlans(allServices, config).filter((s) => String(s.serviceId) !== String(service.serviceId));
  if (others.length) return { fee: 0, reason: 'has another active plan' };
  const c = service.serviceContract || {};
  const twelve = c.contractType === 'CONTRACT_TIME' && Number(c.contractTime) === 12 && String(c.contractTimeUnits).toUpperCase() === 'MONTHS';
  if (!twelve) return { fee: 0, reason: 'no 12-month contract' };
  const expires = String(c.contractExpires || '').slice(0, 10);
  if (!expires) return { fee: 0, reason: 'contract end date missing' };
  if (expires <= todayYmd) return { fee: 0, reason: `contract ended ${expires}` };
  const created = String(service.createdDate || '').slice(0, 10);
  if (!created || created < config.feeStartDate) return { fee: 0, reason: `signed ${created || '(unknown)'}, before the $50 fee started` };
  const list = Number(service.initialAmount);
  const discount = Number(service.initialDiscount) || 0;
  if (!Number.isFinite(list)) return { fee: 0, reason: 'initial price missing' };
  const paid = Math.round((list - discount) * 100) / 100;
  const prices = config.twelveMonthInitialPrices[planKey(service.serviceCategoryName)] || [];
  if (discount >= config.feeAmount) return { fee: config.feeAmount, reason: `took the 12-month discount (${money(discount)} off), contract runs to ${expires}` };
  if (prices.includes(paid)) return { fee: config.feeAmount, reason: `paid the 12-month price (${money(paid)}), contract runs to ${expires}` };
  return { fee: 0, reason: `paid ${money(paid)}, not a 12-month price` };
}

// The loyalty rate (Daniel, Dec 8, 2026): a set percent off the recurring
// price, rounded down to the dollar, for less service (content.json
// loyalty.change). The price is the invoice schedule amount (a month), else
// the per-treatment price (mosquito billed per service). No recurring price
// (prepaid for the year, or nothing set) = no offer: prepaid plans get no
// discounts. No minimum tenure.
function loyaltyRate(service, key, config, copy) {
  const pct = Number((config.loyaltyPercent || {})[key]);
  if (!pct || !copy?.loyalty) return null;
  const scheduled = Number(service.invoiceScheduledAmount) || 0;
  const perVisit = Number(service.regularAmount) || 0;
  const was = scheduled > 0 ? scheduled : perVisit > 0 ? perVisit : 0;
  if (!was) return null;
  const price = Math.floor((was * (100 - pct)) / 100);
  if (price <= 0 || price >= was) return null;
  return { pct, was, price, unit: scheduled > 0 ? 'month' : 'treatment', change: copy.loyalty.change, legal: copy.loyalty.legal || null };
}

// The line added to a TermiteShield service's initial and regular
// instructions when the customer takes the loyalty rate and gives up the
// damage warranty (Daniel, Dec 8: the account's record of the waiver).
const WAIVER_MARK = 'DAMAGE WARRANTY WAIVED';
function warrantyNote(loyalty, dateText, taskId) {
  return `** ${WAIVER_MARK} ${dateText}: customer accepted a ${loyalty.pct}% price reduction (${money(loyalty.was)} -> ${money(loyalty.price)} a ${loyalty.unit}) on the cancel form and agreed to give up the termite damage warranty. Retreatment warranty only. Cancel form task ${taskId}. **`;
}

// "Jul 2027" for the page.
function monthYear(ymd) {
  const [y, m] = String(ymd).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

const firstNameOf = (c) => {
  const f = clean(c?.firstName).split(' ')[0] || '';
  return /^[A-Za-z][A-Za-z'-]+$/.test(f) ? f[0].toUpperCase() + f.slice(1).toLowerCase() : null;
};

function addressOf(service, customer) {
  const a = service.serviceAddress || customer?.primaryAddress || {};
  return [clean(a.address), clean(a.city)].filter(Boolean).join(', ') || null;
}

// Office holidays from today through a year out, for the page's date picker.
function holidayList(todayYmd) {
  const y = Number(todayYmd.slice(0, 4));
  return [...Object.keys(cal.holidaysForYear(y)), ...Object.keys(cal.holidaysForYear(y + 1))].filter((d) => d >= todayYmd).sort();
}

// Everything the page needs, saved to Drive under the token. Only what the
// customer may see goes in "page"; the rest is for the routine.
// What the office wrote on the Cancel Request task, minus the [AI TASK]
// notes the routine appends (Daniel, Dec 14, 2026: the office puts
// instructions there, e.g. how to sign, no fees, a refund already settled).
function officeNote(task) {
  return String(task?.description || '')
    .split(/\n\s*\n/)
    .filter((para) => !para.trim().startsWith(PREFIX))
    .join('\n\n')
    .trim()
    .slice(0, 2000);
}

// noFee: the office said on the task not to charge a cancel fee, so the page
// shows none and the final bill leaves it out.
// mode 'freeze' (Daniel, Dec 16, 2026): the customer only asked to pause, so
// the page shows the pause choice and nothing about cancelling (no fee, no
// offers, no final bill). Each page plan also carries mode, so the page can
// tell without a change to the Apps Script relay (it returns plans whole).
const MODES = ['cancel', 'freeze'];
function buildSnapshot({ token, task, customer, services, appointments, signer, nowMs, config, content, noFee = false, mode = 'cancel' }) {
  if (!MODES.includes(mode)) throw new Error(`unknown mode ${mode}`);
  const freeze = mode === 'freeze';
  const today = cal.toEastern(nowMs).date;
  const plans = cancellablePlans(services, config);
  const visits = (appointments || []).filter((a) => a.statusId === 'SVC_TICK_COMPLETED').length;
  // "May 2024" for the welcome card and the loyalty offer.
  const acquired = String(customer.dateAcquired || '').slice(0, 10);
  const since = /^\d{4}-\d{2}/.test(acquired) ? new Date(Date.UTC(Number(acquired.slice(0, 4)), Number(acquired.slice(5, 7)) - 1, 15)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : null;
  const pagePlans = plans.map((s) => {
    const key = planKey(s.serviceCategoryName);
    const c = content.plans[key];
    const monthly = monthlyOf(s);
    const fee = freeze ? { fee: 0, reason: 'freeze form (no cancel)' } : noFee ? { fee: 0, reason: 'waived by the office on the Cancel Request task' } : earlyCancelFee(s, services, config, today);
    return {
      serviceId: String(s.serviceId),
      key,
      name: c.name || clean(s.serviceCategoryName),
      address: addressOf(s, customer),
      covers: c.covers,
      seeing: c.seeing,
      fix: c.fix,
      loyalty: freeze ? null : loyaltyRate(s, key, config, c),
      // The plan's next booked visit, for "Keep my schedule (next: Mar 2)".
      nextVisit: openAppointments({ serviceId: s.serviceId }, appointments).find((a) => a.date >= today)?.date || null,
      eco: c.eco,
      monthly,
      prepay: !freeze && c.prepay && monthly ? monthly * 10 + 9 : null,
      fee: fee.fee,
      feeThrough: fee.fee ? monthYear(s.serviceContract.contractExpires) : null,
      finalVisit: c.finalVisit,
      mode,
      _feeReason: fee.reason,
      _loyaltyOffice: c.loyalty?.office || null,
      _categoryName: clean(s.serviceCategoryName),
    };
  });
  return {
    v: 1,
    token,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + config.linkHours * 3600 * 1000).toISOString(),
    taskId: String(task.taskId),
    customerId: String(customer.customerId),
    signer,
    mode,
    officeNote: officeNote(task) || null,
    testMode: !!config.testMode,
    page: {
      mode,
      firstName: firstNameOf(customer),
      since,
      visits,
      plans: pagePlans.map(({ _feeReason, _categoryName, ...p }) => p),
      holidays: holidayList(today),
    },
    office: pagePlans.map((p) => ({ serviceId: p.serviceId, category: p._categoryName, feeReason: p._feeReason, loyaltyOffice: p._loyaltyOffice })),
  };
}

// Is this task one the cancel form handles? Cancel Request group or
// assigned to Claude AI (either one, so a forgotten field doesn't lose it),
// and still open.
function isCancelTask(task, config) {
  if (!task) return { ok: false, why: 'task not found' };
  if (task.statusId && task.statusId !== OPEN) return { ok: false, why: `task is ${task.statusId}, not open` };
  const group = String(task.groupId || '') === config.cancelGroupId;
  const claude = String(task.employeeId || '') === config.claudeEmployeeId;
  if (!group && !claude) return { ok: false, why: 'not in the Cancel Request group and not assigned to Claude AI' };
  return { ok: true, why: [group && 'Cancel Request group', claude && 'assigned to Claude AI'].filter(Boolean).join(' + ') };
}

const formName = (mode) => (mode === 'freeze' ? 'Freeze form' : 'Cancel form');
const sentMarker = (taskId, mode = 'cancel') => `${PREFIX} ${formName(mode)} sent (task ${taskId})`;
const doneMarker = (taskId, serviceId, mode = 'cancel') => `${PREFIX} ${formName(mode)} completed (task ${taskId}, service ${serviceId})`;
const expiredMarker = (taskId, mode = 'cancel') => `${PREFIX} ${formName(mode)} not finished (task ${taskId})`;
// Was a link (either form) already sent for this task?
const sentBefore = (comms, taskId) => (comms || []).some((c) => MODES.some((m) => String(c.subject || '').includes(sentMarker(taskId, m))));

// Expired links the customer never finished (Daniel, Dec 19, 2026: log it on
// the Communications tab so the office sees it). `records` are the link
// records ({ token, taskId, customerId, createdAt, expiresAt, testMode, page });
// `commsFor(customerId)` gives that customer's Communications entries.
// Returns [{ record, action, why }]: action 'log' or 'skip'.
function expiredLinks(records, commsFor, nowMs) {
  const live = records.filter((r) => r && !r.testMode && r.taskId && r.customerId);
  return live.map((r) => {
    const mode = r.page?.plans?.some((p) => p.mode === 'freeze') && r.page.plans.every((p) => p.mode === 'freeze') ? 'freeze' : 'cancel';
    const skip = (why) => ({ record: r, mode, action: 'skip', why });
    if (Date.parse(r.expiresAt) > nowMs) return skip('link still open');
    const newer = live.find((o) => o !== r && String(o.customerId) === String(r.customerId) && Date.parse(o.createdAt) > Date.parse(r.createdAt));
    if (newer) return skip(`a newer link went out (task ${newer.taskId})`);
    const comms = commsFor(String(r.customerId)) || [];
    const subjects = comms.map((c) => String(c.subject || ''));
    const base = String(r.taskId).replace(/-\d+$/, '');
    if (subjects.some((s) => MODES.some((m) => s.includes(`${formName(m)} completed (task ${base}`)))) return skip('form finished');
    const sent = Date.parse(r.createdAt);
    if (subjects.some((s, i) => /\[AI TASK\] (Cancel|Freeze) form completed/.test(s) && Date.parse(comms[i].date || comms[i].createdDate || 0) >= sent)) return skip('form finished');
    if (subjects.some((s) => MODES.some((m) => s.includes(expiredMarker(r.taskId, m))))) return skip('already logged');
    return { record: r, mode, action: 'log', why: 'expired, not finished' };
  });
}

function expiredNote({ record, mode, sentLabel, expiredLabel }) {
  const form = mode === 'freeze' ? 'freeze form' : 'cancel form';
  const plans = (record.page?.plans || []).map((p) => p.name).filter(Boolean).join(', ');
  return [
    `The customer didn't finish the ${form}. The link went out ${sentLabel} and expired ${expiredLabel}.`,
    `Nothing was ${mode === 'freeze' ? 'paused' : 'cancelled or paused'}${plans ? `: ${plans} is still active` : ''} and stays on the schedule.`,
    `If they still want to ${mode === 'freeze' ? 'pause' : 'cancel or pause'}, reach out, or make a new Cancel Request task to send a fresh link.`,
    `(Cancel Request task ${record.taskId})`,
  ].join('\n');
}

function linkUrl(config, token) {
  return `${config.pageUrl}?t=${token}`;
}

// What the link is for, in the text and the email.
const LINK_WHAT = { cancel: 'cancel or change your service with us', freeze: 'pause your service with us' };

function linkText({ firstName, url, signerFirst, hours, mode = 'cancel' }) {
  const hi = firstName ? `Hi ${firstName}, here's` : "Hi, here's";
  const sign = signerFirst ? ` -${signerFirst}, Catchy Pest Solutions` : ' -Catchy Pest Solutions';
  const stays = mode === 'freeze' ? 'Your service stays as it is until you finish the form.' : 'Your service stays active until you finish the form.';
  return `${hi} your link to ${LINK_WHAT[mode]}: ${url}\n${stays} The link expires in ${hours} hours.${sign}`;
}

// A usable primary email, or null.
function emailOf(customer) {
  const e = customer?.primaryEmail;
  const address = String(e?.address || '').trim();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address) ? { address, contactMethodId: e.contactMethodId ? String(e.contactMethodId) : null } : null;
}

const htmlEsc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// The email that goes out with the text: same words, a button, the logo
// (inline image cid "catchy-logo").
function linkEmail({ firstName, url, signerFirst, hours, mode = 'cancel' }) {
  const hi = firstName ? `Hi ${firstName},` : 'Hi,';
  const sign = signerFirst ? `${signerFirst}, Catchy Pest Solutions` : 'Catchy Pest Solutions';
  const what = LINK_WHAT[mode];
  const stays = `${mode === 'freeze' ? 'Your service stays as it is' : 'Your service stays active'} until you finish the form. The link expires in ${hours} hours.`;
  const subject = mode === 'freeze' ? 'Your link to pause your service' : 'Your link to cancel or change your service';
  const text = [hi, '', `Here's your link to ${what}:`, url, '', stays, '', sign, '(828) 263-4804'].join('\n');
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#EEF1EE">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EEF1EE"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;font-family:Arial,Helvetica,sans-serif;color:#0E120E">
<tr><td style="padding:24px 28px 8px"><img src="cid:catchy-logo" alt="Catchy Pest Solutions" height="44" style="display:block;height:44px;width:auto"></td></tr>
<tr><td style="padding:8px 28px 0;font-size:16px;line-height:1.5">
<p style="margin:0 0 12px">${htmlEsc(hi)}</p>
<p style="margin:0 0 20px">Here's your link to ${htmlEsc(what)}.</p>
<p style="margin:0 0 20px"><a href="${htmlEsc(url)}" style="display:inline-block;background:#0B7A06;color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 26px;border-radius:12px">Open the form</a></p>
<p style="margin:0 0 20px;font-size:14px;color:#3E473F">${htmlEsc(stays)}</p>
<p style="margin:0 0 4px">${htmlEsc(sign)}</p>
<p style="margin:0 0 24px"><a href="tel:+18282634804" style="color:#0B7A06;text-decoration:none">(828) 263-4804</a></p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject, text, html };
}

// ---------- the finished form ----------

const REASONS = {
  results: 'Not happy with the results',
  pesticide: 'Worried about pesticides',
  price: 'Too expensive',
  notnow: "Don't need it right now",
  moving: 'Moving',
  other: 'Something else',
  pause: 'Asked to pause service (freeze form)',
};
// Saves where the customer picks their next visit, or keeps their schedule
// (all but freeze, transfer and the manager quote).
const BOOKS_VISIT = ['fix', 'eco', 'prepay', 'loyalty', 'move'];

const OFFERS = {
  freeze: 'Service Freeze',
  fix: 'Aggressive Resolution (free visits)',
  eco: 'Eco-friendly products',
  prepay: 'Annual prepay',
  better: 'Better price (manager to quote)',
  move: 'Move plan to new home',
  transfer: 'Transfer plan to buyer',
  loyalty: 'Loyalty rate (less service, lower price)',
};

const longDate = (ymd) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ''))) return null;
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
};

// Strip anything that isn't plain text and cap the length: the answers come
// from a public web page.
const text = (v, max = 600) => clean(v).replace(/[<>]/g, '').slice(0, max);

function normalizeSubmission(raw) {
  const d = raw.details || {};
  return {
    token: text(raw.token, 64),
    serviceId: text(raw.serviceId, 20),
    reason: REASONS[raw.reason] ? raw.reason : 'other',
    probe: REASONS[raw.probe] ? raw.probe : null,
    feedback: text(raw.feedback, 2000),
    offers: (Array.isArray(raw.offers) ? raw.offers : []).filter((k) => OFFERS[k]).slice(0, 2),
    accepted: OFFERS[raw.accepted] ? raw.accepted : null,
    details: {
      freezeMonths: [2, 3, 4].includes(Number(d.freezeMonths)) ? Number(d.freezeMonths) : null,
      restartMonth: text(d.restartMonth, 20) || null,
      visitDate: longDate(d.visitDate) ? d.visitDate : null,
      techNotes: text(d.techNotes, 500) || null,
      keepSchedule: !!d.keepSchedule && !longDate(d.visitDate),
      seeing: (Array.isArray(d.seeing) ? d.seeing : []).map((x) => text(x, 30)).slice(0, 8),
      where: text(d.where, 20) || null,
      newAddress: text(d.newAddress, 200) || null,
      moveDate: longDate(d.moveDate) ? d.moveDate : null,
      startAtNewHome: text(d.startAtNewHome, 40) || null,
      buyerName: text(d.buyerName, 100) || null,
      buyerContact: text(d.buyerContact, 120) || null,
      closingDate: longDate(d.closingDate) ? d.closingDate : null,
      finalDate: longDate(d.finalDate) ? d.finalDate : null,
      finalSkipped: !!d.finalSkipped,
      access: text(d.access, 200) || null,
    },
  };
}

// What to do next, by outcome. Cancel steps follow the Cancellation Policy
// Protocol (Aug 2026), section 5.
// The visit the customer picked on a save (fix, eco, prepay): the office
// books it on that exact day with the customer's notes for the tech. The
// routine never books it. Open appointments are listed so the office moves
// one instead of adding a second.
function visitStep(d, label, open = []) {
  const openList = open.map((a) => `${apptDay(a.date)} ${a.type} (#${a.id})`).join(', ');
  if (d.keepSchedule) {
    return [
      `No extra visit: the customer chose to stay on the regular schedule.${openList ? ` On the schedule: ${openList}.` : ' Nothing is on the schedule yet: book the next regular visit.'}`,
      `Tech note from the customer for the next visit: ${d.techNotes ? `"${d.techNotes}"` : '(none)'}`,
    ];
  }
  return [
    `SCHEDULE ${label} on ${longDate(d.visitDate) || '(no day picked: call the customer)'} (the customer picked this day).${openList ? ` Already on the schedule: ${openList}. Move it to that day rather than adding another.` : ''}`,
    `Tech note from the customer: ${d.techNotes ? `"${d.techNotes}"` : '(none)'}`,
  ];
}

function nextSteps(sub, plan, prepay, account = {}) {
  const d = sub.details;
  const open = account.open || [];
  switch (sub.accepted) {
    case 'freeze':
      return [`Freeze the service for ${d.freezeMonths} months: no charges and no visits until ${d.restartMonth}. Push the invoice schedule and next appointment to ${d.restartMonth}.`];
    case 'fix':
      return [
        ...visitStep(d, `THE FREE VISIT${plan.key === 'signature' ? ' (then a second free visit 1-2 weeks later)' : plan.key === 'critter' ? ' (starts a week of daily trapping)' : ''}`, open),
        `Seeing: ${d.seeing.join(', ') || 'not said'}. Where: ${d.where || 'not said'}.`,
        'Push the invoice schedule out so they aren\'t billed until the round is done (protocol: Aggressive Resolution).',
      ];
    case 'eco':
      return [`Switch the service to the eco-friendly approach${plan.key === 'critter' ? ' (mechanical traps, essential-oil repellents, exclusion; no rodent bait)' : ' (plant-based / essential-oil products, mechanical traps)'}: update the service instructions. Same price.`, ...visitStep(d, 'THE NEXT VISIT', open)];
    case 'prepay':
      return [`Convert to annual prepay: ${money(prepay)} for the year (monthly ${money(plan.monthly)} x 10 + $9). Take payment and update the invoice schedule.`, ...visitStep(d, 'THE NEXT VISIT', open)];
    case 'loyalty': {
      const l = plan.loyalty || {};
      return [
        `Loyalty rate: lower the recurring price to ${money(l.price)} a ${l.unit} (was ${money(l.was)}, ${l.pct}% off): update the ${l.unit === 'month' ? 'invoice schedule amount' : 'per-treatment price'}. Their agreement (and any early-cancel fee) stays as it is. No prepay at this rate.`,
        plan.loyaltyOffice || `Reduce the service as the customer was told: ${l.change}`,
        account.waiverNote ? `Damage warranty waived: the customer accepted this on the form. Claude adds this line to the service's initial and regular instructions (check it's there): "${account.waiverNote}"` : null,
        ...visitStep(d, 'THE NEXT VISIT', open),
      ].filter(Boolean);
    }
    case 'better':
      return ['The customer asked for a better price. Pick a lower rate with a stated reason (protocol: tenure, home size, ...) and text it within 1 business day.'];
    case 'move':
      return [
        `Move the plan to: ${d.newAddress || '(no address given)'}. Moving ${longDate(d.moveDate) || '(date not given)'}.${d.startAtNewHome ? ` Start at the new home: ${d.startAtNewHome}.` : ''}`,
        'Waive the setup fee at the new home. If the new address is outside western NC / upstate SC, text them and close it like a cancel.',
        plan.finalVisit === 'required' ? 'Stations at the old home: move them or pick them up before the move.' : null,
        ...visitStep(d, 'THE FIRST VISIT AT THE NEW HOME', open),
      ].filter(Boolean);
    case 'transfer':
      return [`Transfer the plan to the buyer: ${d.buyerName || '(name not given)'}, ${d.buyerContact || '(no contact given)'}. Closing ${longDate(d.closingDate) || '(date not given)'}.`, 'The plan stays in the customer\'s name until closing.'];
    default:
      return cancelSteps(d, plan, account);
  }
}

// "Dec 8" and "Tue Dec 8" for the office checklist.
const fmtYmd = (ymd, opts) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ''))) return String(ymd || '');
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-US', { ...opts, month: 'short', day: 'numeric', timeZone: 'UTC' }).replace(',', '');
};
const shortDay = (ymd) => fmtYmd(ymd, {});
const apptDay = (ymd) => fmtYmd(ymd, { weekday: 'short' });
const ymdOf = (v) => String(v || '').slice(0, 10);

// This plan's open (not yet done) appointments, soonest first.
function openAppointments(plan, appointments) {
  return (appointments || []).filter((a) => String(a.serviceId) === String(plan.serviceId) && a.statusId === 'SVC_TICK_ACTIVE')
    .sort((a, b) => ymdOf(a.appointmentDate).localeCompare(ymdOf(b.appointmentDate)))
    .map((a) => ({ id: String(a.appointmentId), date: ymdOf(a.appointmentDate), type: clean(a.appointmentTypeName) || 'visit' }));
}

// The final bill for a cancel, worked out from the account so the office
// doesn't have to (Daniel, Dec 8, 2026, protocol section 5):
// - 30-day notice: one more monthly charge, but only if no monthly charge
//   has processed since the last completed visit on this plan.
// - plus the $50 early-cancel fee when the page showed it.
// Monthly charges are this service's invoices with an amount that aren't
// the initial charge (visit-day "Regular Service Charge" invoices are $0).
// Only the newest few invoices are needed (finish.js reads 6): at 28-day
// billing that reaches back past any normal gap between visits.
// invoices null = couldn't read them: the bill says so instead of guessing.
function finalBill({ plan, appointments, invoices, todayYmd }) {
  const sid = String(plan.serviceId);
  const mine = (appointments || []).filter((a) => String(a.serviceId) === sid);
  const done = mine.filter((a) => a.statusId === 'SVC_TICK_COMPLETED' && ymdOf(a.appointmentDate) <= todayYmd).sort((a, b) => ymdOf(b.appointmentDate).localeCompare(ymdOf(a.appointmentDate)));
  const lastVisit = done[0] ? { date: ymdOf(done[0].appointmentDate), type: clean(done[0].appointmentTypeName) || 'visit' } : null;
  const open = openAppointments(plan, appointments);
  const fee = Number(plan.fee) || 0;
  const monthly = Number(plan.monthly) || 0;
  if (!Array.isArray(invoices)) return { known: false, fee, monthly, lastVisit, open };
  const ofPlan = invoices.filter((i) => String(i.serviceId) === sid);
  const charges = ofPlan.filter((i) => Number(i.totalAmount) > 0 && !/initial/i.test(i.title || '')).map((i) => ({ date: ymdOf(i.invoiceDate), amount: Number(i.totalAmount), paid: Number(i.paidAmount) >= Number(i.totalAmount) - 0.005 })).sort((a, b) => a.date.localeCompare(b.date));
  const unpaid = ofPlan.filter((i) => Number(i.totalAmount) - (Number(i.paidAmount) || 0) > 0.005).map((i) => ({ id: String(i.invoiceId), date: ymdOf(i.invoiceDate), due: Math.round((Number(i.totalAmount) - (Number(i.paidAmount) || 0)) * 100) / 100 }));
  const since = lastVisit ? charges.filter((c) => c.date >= lastVisit.date) : charges;
  const notice = since.length ? 0 : monthly;
  return { known: true, fee, monthly, notice, total: notice + fee, lastVisit, chargesSince: since, open, unpaid };
}

// The tech note on the final visit names the stations this plan has
// (Daniel, Dec 16, 2026: rodent OR termite, never both): Critter Control =
// rodent stations, TermiteShield = termite stations, Catchy Club (pest,
// critter and termite in one) = every station on the property, plans with
// no stations (Signature) = just the complimentary final service.
const STATIONS = { critter: 'REMOVE ALL RODENT STATIONS', termite: 'REMOVE ALL TERMITE STATIONS', club: 'REMOVE ALL STATIONS ON THE PROPERTY' };
function finalVisitNote(key) {
  return ['FINAL VISIT', STATIONS[key], 'perform complimentary final service if customer would like.'].filter(Boolean).join(' - ');
}

// The cancel checklist for Steve: the final visit (or that there isn't
// one), the exact final bill, the contract and the invoice schedule.
function cancelSteps(d, plan, { bill } = {}) {
  const b = bill || { known: false, fee: Number(plan.fee) || 0, monthly: Number(plan.monthly) || 0, open: [] };
  const openList = (b.open || []).map((a) => `${apptDay(a.date)} ${a.type} (#${a.id})`).join(', ');
  const steps = [];
  // 1. Final visit.
  if (d.finalDate) {
    steps.push(`1. Final visit: ${longDate(d.finalDate)} (customer's pick). Create the appointment. Tech note: "${finalVisitNote(plan.key)}"${d.access ? ` Access: ${d.access}.` : ''}${openList ? ` Cancel the other open appointments: ${openList}.` : ''}`);
  } else if (plan.finalVisit === 'none' || d.finalSkipped) {
    steps.push(`1. Final visit: ${plan.finalVisit === 'none' ? 'none for this plan' : 'DECLINED by the customer'}. No appointment, nobody goes out.${openList ? ` Cancel the open appointment${b.open.length > 1 ? 's' : ''}: ${openList}.` : ' No open appointments.'}`);
  } else {
    steps.push(`1. Final visit: REQUIRED (stations come out) but no date was picked. Call the customer to book it.${openList ? ` Open appointments: ${openList}.` : ''}`);
  }
  // 2. Final bill.
  const feeLine = b.fee ? `${money(b.fee)} early-cancel fee (12-month agreement; shown to the customer on the form).` : `No early-cancel fee (not shown to the customer: ${plan.feeReason || 'rule did not apply'}).`;
  if (b.known) {
    const visit = b.lastVisit ? `last visit on ${shortDay(b.lastVisit.date)}` : 'start of the plan';
    const charged = b.chargesSince.map((c) => `${shortDay(c.date)} ${money(c.amount)}${c.paid ? '' : ' UNPAID'}`).join(', ');
    const noticeLine = b.notice
      ? `${money(b.notice)} 30-day notice (one month): no monthly charge has processed since the ${visit}.`
      : `No 30-day notice charge: the monthly charge already processed since the ${visit}: ${charged}.`;
    const invoice = b.total ? (d.finalDate ? `Bill ${money(b.total)} with the final visit.` : `Create one invoice for ${money(b.total)}.`) : 'Nothing to bill.';
    steps.push(`2. FINAL BILL: ${money(b.total)}. ${invoice}\n   - ${noticeLine}\n   - ${feeLine}${b.unpaid.length ? `\n   - Also open on this plan: ${b.unpaid.map((u) => `invoice #${u.id} (${shortDay(u.date)}) ${money(u.due)} unpaid`).join(', ')}. Collect it with the final bill.` : ''}`);
  } else {
    steps.push(`2. Final bill: couldn't read the invoices, so check them: the 30-day notice is one month (${money(b.monthly)}) only if no monthly charge has processed since the ${b.lastVisit ? `last visit (${shortDay(b.lastVisit.date)})` : 'last visit'}.\n   - ${feeLine}`);
  }
  steps.push(`3. Details tab > Service Contract: Contract Complete ${d.finalDate ? 'after the final visit' : 'now'}; "After agreement is fulfilled" = Complete Service; Save.`);
  steps.push('4. Delete the recurring invoice schedule.');
  steps.push('Refunds need Daniel\'s approval.');
  return steps;
}

function outcomeLine(sub, plan = {}, d = sub.details, mode = 'cancel') {
  if (mode === 'freeze') return `PAUSED until ${d.restartMonth || '(month not picked)'}`;
  switch (sub.accepted) {
    case 'freeze': return `KEPT: paused until ${d.restartMonth}`;
    case 'fix': return `KEPT: free visit ${longDate(d.visitDate) || '(date?)'}`;
    case 'eco': return 'KEPT: switching to eco-friendly';
    case 'prepay': return 'KEPT: annual prepay';
    case 'better': return 'KEPT for now: wants a better price';
    case 'loyalty': return `KEPT: loyalty rate ${plan.loyalty ? `${money(plan.loyalty.price)}/${plan.loyalty.unit === 'month' ? 'mo' : 'treatment'}` : ''}`.trim();
    case 'move': return 'KEPT: moving the plan';
    case 'transfer': return 'KEPT: transfer to buyer';
    default: return 'CANCEL';
  }
}

// The confirmation text the routine sends the customer when the form is done
// (Daniel, Dec 7: the office doesn't text; the routine confirms). Only says
// what the page already told them.
function confirmationText(sub, plan, firstName, signer) {
  const d = sub.details;
  const hi = firstName ? `Thanks ${firstName}` : 'Thanks';
  const sign = signer ? ` -${signer}, Catchy Pest Solutions` : ' -Catchy Pest Solutions';
  const day = (ymd) => (longDate(ymd) || '').replace(/, \d{4}$/, '');
  let body;
  switch (sub.accepted) {
    case 'freeze': body = d.restartMonth ? `your ${plan.name} is paused until ${d.restartMonth}. No charges until then.` : `we got your request to pause your ${plan.name}. We'll be in touch to confirm the dates.`; break;
    case 'fix': body = `you're on the schedule for a free visit ${d.visitDate ? day(d.visitDate) : 'on the day you picked'}. You'll get your arrival window before the visit.`; break;
    case 'eco': body = `we're switching your ${plan.name} to ${plan.key === 'critter' ? 'traps, repellents and exclusion, no bait,' : 'our plant-based line'} starting with your next visit${d.visitDate ? ` on ${day(d.visitDate)}` : ''}. Same price.`; break;
    case 'prepay': body = `we're switching your ${plan.name} to ${money(plan.prepay)} for the year.${d.visitDate ? ` Your next visit: ${day(d.visitDate)}.` : ''} We'll be in touch to take the payment.`; break;
    case 'loyalty': body = plan.loyalty ? `your ${plan.name} is now ${money(plan.loyalty.price)} a ${plan.loyalty.unit}, starting with your next ${plan.loyalty.unit === 'month' ? 'bill' : 'treatment'}.${d.visitDate ? ` Your next visit: ${day(d.visitDate)}.` : ''}` : 'your new rate is in.'; break;
    case 'better': body = 'a manager is looking over your plan and will text you a better price within 1 business day.'; break;
    case 'move': body = `we'll move your ${plan.name} to your new home${d.newAddress ? ` at ${d.newAddress}` : ''}${d.visitDate ? `. First visit there: ${day(d.visitDate)}` : ' and keep your regular schedule there'}.`; break;
    case 'transfer': body = `we'll reach out to the buyer about taking over your ${plan.name} before closing.`; break;
    default:
      body = `your ${plan.name} cancellation is in.${d.finalDate ? ` ${plan.finalVisit === 'required' ? 'Final visit' : 'Final treatment'}: ${day(d.finalDate)}.` : ''} Thanks for the honest feedback. We'd be glad to have you back anytime.`;
  }
  return `${hi}, ${body}${sign}`;
}

// Everything the finished form writes.
function formResults({ raw, snapshot, customer, nowMs, config, appointments = null, invoices = null }) {
  const mode = snapshot.mode === 'freeze' ? 'freeze' : 'cancel';
  const form = formName(mode);
  const sub = normalizeSubmission(raw);
  // The freeze form only pauses: whatever the page sent, it is a freeze
  // (no cancel, no other offer).
  if (mode === 'freeze') Object.assign(sub, { reason: 'pause', probe: null, offers: [], accepted: 'freeze' });
  const plan = snapshot.page.plans.find((p) => p.serviceId === sub.serviceId);
  if (!plan) throw new Error(`service ${sub.serviceId} is not on this link`);
  const office = snapshot.office.find((o) => o.serviceId === sub.serviceId) || {};
  const name = [clean(customer.firstName), clean(customer.lastName)].filter(Boolean).join(' ') || `Customer ${snapshot.customerId}`;
  const outcome = outcomeLine(sub, plan, sub.details, mode);
  const test = config.testMode ? 'TEST ' : '';
  const reason = REASONS[sub.reason] + (sub.probe === 'notnow' ? ' (asked again: really just not needed right now)' : sub.probe ? ` (asked again: ${REASONS[sub.probe]})` : '');
  const shown = sub.offers.map((k) => `${OFFERS[k]}${k === sub.accepted ? ' - ACCEPTED' : ' - declined'}`);
  const bill = sub.accepted ? null : finalBill({ plan, appointments, invoices, todayYmd: cal.toEastern(nowMs).date });
  const waiverNote = sub.accepted === 'loyalty' && plan.key === 'termite' && plan.loyalty ? warrantyNote(plan.loyalty, longDate(cal.toEastern(nowMs).date).replace(/^\w+, /, ""), snapshot.taskId) : null;
  const steps = mode === 'freeze' && !sub.details.freezeMonths ? ['The customer sent the freeze form without a length. Call them to ask how long to pause, then push the invoice schedule and next appointment.'] : nextSteps(sub, { ...plan, feeReason: office.feeReason, loyaltyOffice: office.loyaltyOffice }, plan.prepay, { bill, open: openAppointments(plan, appointments), waiverNote });
  const lines = [
    `${name} (#${snapshot.customerId}) finished the ${form.toLowerCase()} for ${plan.name} at ${plan.address || 'their address'}.`,
    `Outcome: ${outcome}`,
    mode === 'freeze' ? 'The customer asked to pause, so they got the freeze form (no cancel options).' : `Reason: ${reason}`,
    mode === 'freeze' ? null : `Offers: ${shown.join('; ') || 'none'}`,
    `${mode === 'freeze' ? 'Note from the customer' : 'Feedback to the owners'}: ${sub.feedback ? `"${sub.feedback}"` : '(none)'}`,
    '',
    'Next steps:',
    ...steps.map((s) => (/^\d\./.test(s) ? s : `- ${s}`)),
    '',
    ...(snapshot.officeNote ? [`Office note on the Cancel Request task: "${snapshot.officeNote}"`, ''] : []),
    `From the Cancel Request task ${snapshot.taskId}${snapshot.signer ? ` created by ${snapshot.signer}` : ''}.`,
  ].filter((x) => x !== null);
  const description = lines.join('\n');
  const due = nextBusinessDayIso(nowMs);
  const slack = [
    `${config.testMode ? '[TEST] ' : ''}${form}: *${name}* (#${snapshot.customerId}), ${plan.name}`,
    `*${outcome}*`,
    mode === 'freeze' ? null : `Reason: ${reason}`,
    `${mode === 'freeze' ? 'Note' : 'Feedback'}: ${sub.feedback ? `"${sub.feedback}"` : '(none)'}`,
    !bill && BOOKS_VISIT.includes(sub.accepted) ? (sub.details.visitDate ? `Visit to book: ${apptDay(sub.details.visitDate)}` : sub.details.keepSchedule ? 'No extra visit (regular schedule)' : 'Visit: no day picked') + (sub.details.techNotes ? ` (note: "${sub.details.techNotes}")` : '') : null,
    bill ? `Final bill: ${bill.known ? money(bill.total) : 'check invoices'}${sub.details.finalDate ? `, final visit ${apptDay(sub.details.finalDate)}` : sub.details.finalSkipped ? ', final visit declined' : ''}` : null,
    snapshot.officeNote ? `Office note on the task: "${snapshot.officeNote.replace(/\s+/g, ' ')}"` : null,
  ].filter(Boolean).join('\n');
  return {
    mode,
    form,
    submission: sub,
    plan,
    outcome,
    bill,
    saved: !!sub.accepted,
    task: {
      title: `${test}${form}: ${outcome} (${plan.name})`.slice(0, 120),
      taskTypeId: config.resultsTaskTypeId,
      statusId: OPEN,
      description,
      employeeId: config.testMode ? config.testResultsEmployeeId : config.resultsEmployeeId,
      partyId: snapshot.customerId,
      startDate: cal.easternIso(nowMs),
      dueDate: due,
    },
    communication: { subject: doneMarker(snapshot.taskId, sub.serviceId, mode), content: description },
    waiverNote,
    confirmation: confirmationText(sub, plan, snapshot.page.firstName, snapshot.signer),
    slack,
  };
}

// Briostack wants an existing contact method on every Communications entry:
// the customer's "Unknown" one when they have it (where the AI routines log),
// else the phone or email the message went to (src/callReview/systemTasks.js).
function contactMethodFor(comms, fallbackId) {
  for (const m of comms || []) {
    const cm = (m.contactMethods || []).find((x) => x.contactMethodType === 'UNKNOWN' && x.contactMethodId);
    if (cm) return String(cm.contactMethodId);
  }
  return fallbackId ? String(fallbackId) : null;
}

// The fire text is the relay's JSON, sometimes wrapped in other text.
function parsePayload(raw) {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  try {
    const p = JSON.parse(raw.slice(start, end + 1));
    const answers = p.answers || p;
    const token = String(p.token || answers.token || '');
    return token ? { token, answers: { ...answers, token } } : null;
  } catch {
    return null;
  }
}

// 5 PM Eastern on the next business day.
function nextBusinessDayIso(nowMs) {
  let d = cal.addDays(cal.toEastern(nowMs).date, 1);
  while (!cal.isBusinessDay(d)) d = cal.addDays(d, 1);
  return cal.easternIso(cal.easternToMs(d, '17:00'));
}

module.exports = {
  OPEN, DONE, PREFIX, REASONS, OFFERS, BOOKS_VISIT, WAIVER_MARK, MODES, loyaltyRate, warrantyNote, finalVisitNote, formName,
  planKey, cancellablePlans, earlyCancelFee, officeNote, buildSnapshot, isCancelTask, sentMarker, doneMarker, sentBefore, expiredMarker, expiredLinks, expiredNote,
  finalBill, linkUrl, linkText, linkEmail, emailOf, firstNameOf, contactMethodFor, normalizeSubmission, formResults, parsePayload, confirmationText, nextBusinessDayIso, holidayList, monthYear,
};
