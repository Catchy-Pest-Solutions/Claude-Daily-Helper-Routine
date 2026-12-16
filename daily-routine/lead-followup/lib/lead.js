// Pure decision logic for prepare.js: payload, contact, booked status, which
// ATS call is the customer's, and how lead.json looks. No I/O here.
const cal = require('../../src/callReview/calendar');
const { normalizePhone, OUTCOME_TEXT } = require('../../src/callReview/callAnalysis');
const { htmlToText } = require('./voicemail');

const LOG_PREFIX = '[AI FOLLOW-UP';
const SCRATCHED = new Set(['CSC_SCRATCH', 'CSC_CANCELLED', 'CSC_CANCELED']);
// A call this short is a hang-up or a ring, not a conversation.
const MIN_TALK_SEC = 20;

// Customer ID from a Briostack webhook payload. The exact shape is confirmed
// on the first real delivery; until then accept the likely spellings.
function customerIdFromPayload(payload) {
  let obj = payload;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch {
      const m = /"?customer_?id"?\s*[:=]\s*"?(\d+)/i.exec(obj);
      return m ? m[1] : null;
    }
  }
  const seen = new Set();
  function walk(o, depth) {
    if (!o || typeof o !== 'object' || depth > 6 || seen.has(o)) return null;
    seen.add(o);
    for (const [k, v] of Object.entries(o)) {
      if (/^customer_?id$/i.test(k) && /^\d+$/.test(String(v))) return String(v);
    }
    const kind = String(o.resourceType || o.resource || o.type || o.entity || o.event || '').toUpperCase();
    if (kind.includes('CUSTOMER')) {
      for (const k of ['id', 'resourceId', 'entityId']) if (/^\d+$/.test(String(o[k] ?? ''))) return String(o[k]);
    }
    for (const v of Object.values(o)) {
      const found = typeof v === 'string' && v.trim().startsWith('{') ? walk(safeParse(v), depth + 1) : walk(v, depth + 1);
      if (found) return found;
    }
    return null;
  }
  return walk(obj, 0);
}

// The service a WHEVENT_SERVICE_CREATE payload is about (Daniel, Dec 8,
// 2026: the routine fires on a new service, for new and existing customers).
// From resource.serviceId, else the resource-uri ".../services/123". Null
// for a customer-create payload.
function serviceIdFromPayload(payload) {
  const obj = typeof payload === 'string' ? safeParse(payload) : payload;
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload || {});
  const event = String(obj?.event || '');
  if (obj && !/SERVICE/i.test(event) && !/"serviceId"/.test(text)) return null;
  const direct = obj?.resource?.serviceId ?? obj?.serviceId;
  if (/^\d+$/.test(String(direct ?? ''))) return String(direct);
  const m = /resource-uri\\?"?\s*:\s*\\?"[^"]*\/services\/(\d+)/.exec(text);
  if (m) return m[1];
  if (/SERVICE/i.test(event) && /^\d+$/.test(String(obj?.resource?.id ?? ''))) return String(obj.resource.id);
  return null;
}

// The webhook event name, e.g. "WHEVENT_SERVICE_CREATE", or null.
function eventFromPayload(payload) {
  const obj = typeof payload === 'string' ? safeParse(payload) : payload;
  return obj?.event ? String(obj.event) : null;
}

// Services created together are one booking (a plan plus a quote, two
// plans): everything created from BATCH_MS before the triggering service on.
const BATCH_MS = 30 * 60000;

// Which services this run is about. For a service-create payload: the live
// services created from 30 minutes before the triggering service on (the
// triggering one always included). For a customer-create payload: every
// live service (the old behaviour). `others` is the rest of the account
// (any status but scratched), which tells whether this is an existing
// customer adding a service.
function splitServices(services, triggerId) {
  const live = services.filter((s) => !SCRATCHED.has(s.statusId) && !s.cancelDate);
  if (!triggerId) return { batch: live, others: [] };
  const trigger = services.find((s) => String(s.serviceId) === String(triggerId));
  const t = Date.parse(trigger?.createdDate);
  const inBatch = (s) => String(s.serviceId) === String(triggerId) || (Number.isFinite(t) && Date.parse(s.createdDate) >= t - BATCH_MS);
  return {
    batch: live.filter(inBatch),
    others: services.filter((s) => !inBatch(s) && s.statusId !== 'CSC_SCRATCH'),
  };
}

// An existing customer: the account has another real (not quote, not Leads
// Marketing) service outside this batch, past or present. Returns the
// account summary for lead.json.
function accountInfo(others, notBookedCategories) {
  const notBooked = new Set(notBookedCategories.map((c) => c.trim().toLowerCase()));
  const list = others.map((s) => ({
    category: clean(s.serviceCategoryName),
    status: s.statusId,
    active: !SCRATCHED.has(s.statusId) && !s.cancelDate,
    quote: notBooked.has(clean(s.serviceCategoryName).toLowerCase()),
    createdAt: s.createdDate || null,
  }));
  const real = list.filter((s) => !s.quote);
  const since = real.map((s) => Date.parse(s.createdAt)).filter(Number.isFinite);
  return {
    existingCustomer: real.length > 0,
    customerSince: since.length ? cal.easternIso(Math.min(...since)).slice(0, 10) : null,
    otherServices: list,
  };
}

// Who created the record, from the payload's "initiator-uri"
// (".../rest/v1/employees/16195"). Returns the employee ID or null.
function initiatorFromPayload(payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload || {});
  const m = /initiator-uri\\?"?\s*:\s*\\?"[^"]*\/employees\/(\d+)/.exec(text);
  return m ? m[1] : null;
}

// The skipped category (config.skipCategories) a service or service-create
// payload is in, or null. Matched by category ID, or by name ignoring case,
// spacing and "&" vs "and" (Daniel, Dec 8, 2026: Remediation & Specialty
// Services gets no follow-up).
function skippedCategory(source, skipCategories) {
  const obj = typeof source === 'string' ? safeParse(source) : source;
  const s = obj?.resource && typeof obj.resource === 'object' ? obj.resource : obj;
  if (!s || !Array.isArray(skipCategories) || !skipCategories.length) return null;
  const norm = (x) => String(x || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  const id = String(s.serviceCategoryId ?? '').trim();
  const name = norm(s.serviceCategoryName);
  const hit = skipCategories.find((c) => (id && String(c.id) === id) || (name && norm(c.name) === name));
  return hit ? hit.name || String(hit.id) : null;
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

const clean = (s) => (s == null ? '' : String(s).trim());

function formatAddress(a) {
  if (!a || !a.address) return null;
  const stateZip = [clean(a.stateOrProvince), clean(a.postalCode)].filter(Boolean).join(' ');
  return [clean(a.address), clean(a.city), stateZip].filter(Boolean).join(', ');
}

// E.164 phone for texting. Briostack doesn't say which number is a cell, so
// take the first number (primary, then secondary) that has text
// notifications on, or else the first number at all.
function pickMobile(c) {
  const phones = [c.primaryPhone, c.secondaryPhone].filter((p) => p && normalizePhone(p.number));
  const p = phones.find((x) => x.textNotifications !== false) || phones[0];
  return p ? { e164: `+1${normalizePhone(p.number)}`, contactMethodId: p.contactMethodId || null } : null;
}

function customerInfo(c) {
  const firstName = clean(c.firstName) || null;
  const lastName = clean(c.lastName) || null;
  const mobile = pickMobile(c);
  const email = clean(c.primaryEmail?.address) || null;
  const phones10 = [c.primaryPhone, c.secondaryPhone].map((p) => normalizePhone(p?.number)).filter(Boolean);
  return {
    id: String(c.customerId),
    firstName,
    lastName,
    name: [firstName, lastName].filter(Boolean).join(' ') || null,
    mobile: mobile?.e164 || null,
    email,
    serviceAddress: formatAddress(c.primaryAddress),
    createdAt: c.dateAcquired || null,
    contactMethodIds: { phone: mobile?.contactMethodId || null, email: c.primaryEmail?.contactMethodId || null },
    phones10: [...new Set(phones10)],
  };
}

// When the record was created. dateAcquired is exact on a fresh record but
// can later be reset to midnight (seen after a quote became a booking), so
// take the earliest of it and the services'/appointments' createdDate.
function creationMs(dateAcquired, services, appointments) {
  const times = [...services, ...appointments].map((x) => Date.parse(x.createdDate)).filter(Number.isFinite);
  const acquired = Date.parse(dateAcquired);
  if (Number.isFinite(acquired) && !/T00:00:00(\.0+)?/.test(String(dateAcquired))) times.push(acquired);
  return times.length ? Math.min(...times) : null;
}

// A follow-up already logged on the Communications tab. With sinceMs (a
// service-create run: the triggering service's creation), only entries from
// then on count, so an existing customer's earlier follow-up doesn't block a
// new service's.
const alreadySent = (comms, sinceMs = null) =>
  comms.some((m) => (clean(m.subject).startsWith(LOG_PREFIX) || clean(m.content).startsWith(LOG_PREFIX)) && (sinceMs == null || !(Date.parse(m.date) < sinceMs - 60000)));

// "11:00:00" -> "11 AM", "13:30:00" -> "1:30 PM"
function clock(t) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
  if (!m) return null;
  const h = Number(m[1]);
  const min = m[2];
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `${h12}${min === '00' ? '' : `:${min}`} ${suffix}`;
}

function timeWindow(appt) {
  const from = clock(appt.arrivalFrom);
  const thru = clock(appt.arrivalThru);
  if (!from || !thru) return null;
  return from.slice(-2) === thru.slice(-2) ? `${from.slice(0, -3)}–${thru}` : `${from}–${thru}`;
}

function dayLabel(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' });
}

const money = (n) => (Number(n) > 0 ? `$${Math.round(Number(n)).toLocaleString('en-US')}` : null);

// Services with scratched/cancelled ones removed and names trimmed, the next
// real appointment for each, whether any of them is a booking, and whether
// any is a commercial category (which can be a quote, not a booking: Daniel,
// Oct 28).
// details: optional { [serviceId]: detail record } for the instructions.
function servicesInfo(services, appointments, notBookedCategories, details = {}) {
  const notBooked = new Set(notBookedCategories.map((c) => c.trim().toLowerCase()));
  const live = services.filter((s) => !SCRATCHED.has(s.statusId) && !s.cancelDate);
  const out = live.map((s) => {
    const category = clean(s.serviceCategoryName);
    const isQuote = notBooked.has(category.toLowerCase());
    const appts = appointments
      .filter((a) => String(a.serviceId) === String(s.serviceId) && a.statusId !== 'SVC_TICK_CANCELLED')
      .sort((a, b) => String(a.appointmentDate).localeCompare(String(b.appointmentDate)));
    const real = appts.filter((a) => clean(a.appointmentTypeName).toLowerCase() !== 'place holder');
    const next = isQuote ? null : real.find((a) => a.statusId === 'SVC_TICK_ACTIVE') || null;
    const quoted = appts.find((a) => Number(a.price) > 0)?.price;
    const detail = details[s.serviceId] || null;
    const net = Number(s.initialAmount) > 0 ? Math.round(s.initialAmount - (Number(s.initialDiscount) || 0)) : null;
    const instructions = serviceInstructions(detail);
    return {
      category,
      booked: !isQuote,
      commercial: /commercial/i.test(category),
      status: s.statusId,
      // Initial price net of the service's discount (e.g. $397 - $50 = $347);
      // "Quote -" services hold the quoted price in regularAmount.
      price: money(Number(s.initialAmount) > 0 ? s.initialAmount - (Number(s.initialDiscount) || 0) : isQuote ? s.regularAmount || quoted : quoted),
      discount: money(s.initialDiscount),
      recurringPrice: isQuote ? null : money(s.regularAmount),
      appointmentDate: next?.appointmentDate || null,
      appointmentDay: next?.appointmentDate ? dayLabel(next.appointmentDate) : null,
      timeWindow: next ? timeWindow(next) : null,
      createdAt: s.createdDate || null,
      serviceId: String(s.serviceId),
      // Booked initial fee in dollars (net of the service's discount), for the commission kudos.
      initialAmount: isQuote ? null : net,
      discountAmount: Number(s.initialDiscount) || 0,
      // The first appointment's price (the office takes a One Time Service or WDIR credit off it by hand).
      appointmentPrice: isQuote || !real[0] || real[0].price == null || real[0].price === '' || !Number.isFinite(Number(real[0].price)) ? null : Number(real[0].price),
      salesRep: salesRep(detail) || salesRep(s),
      initialInstructions: instructions.initial,
      regularInstructions: instructions.regular,
    };
  });
  return { services: out, booked: out.some((s) => s.booked), commercial: out.some((s) => s.commercial) };
}

// The office's notes on a service (Daniel, Dec 8, 2026): the service detail
// record (GET customers/{id}/services/{sid}) has initialServiceInstructions
// and, on recurring plans, the regular visits' instructions. Reps often type
// what was said on the call there (the pest, where, what was promised).
// Any field named like "...instructions" is read, so a regular-visit field
// spelled differently still comes through.
function serviceInstructions(detail, max = 2000) {
  const out = { initial: null, regular: null };
  for (const [k, v] of Object.entries(detail || {})) {
    if (!/instructions?$/i.test(k) || typeof v !== 'string' || !v.trim()) continue;
    const text = v.replace(/\r\n/g, '\n').trim().slice(0, max);
    if (/^initial/i.test(k)) out.initial = text;
    else if (/^regular|^recurring|^maintenance/i.test(k)) out.regular = text;
    else out.regular = out.regular ? `${out.regular}\n${text}` : text;
  }
  return out;
}

// The service's primary sales rep: { employeeId, name } from the list or
// detail record (primarySalesRepId, primarySalesRepName "B, Steve").
function salesRep(s) {
  const id = s?.primarySalesRepId != null && String(s.primarySalesRepId).trim() ? String(s.primarySalesRepId).trim() : null;
  const raw = clean(s?.primarySalesRepName);
  const name = raw.includes(',') ? raw.split(',').reverse().map((x) => x.trim()).filter(Boolean).join(' ') : raw || null;
  return id || name ? { employeeId: id, name } : null;
}

// Commission kudos for the rep who booked it (Daniel, Dec 8, 2026): 4% of the
// initial fee of each booked service, to the service's primary sales rep,
// else whoever created the customer. Rate, reps (Briostack ID -> Slack ID,
// noDm for Daniel) and the categories that never pay come from
// payroll/config.json so the estimate matches Thursday's payroll. Payroll
// pays it once the first visit is completed. Returns null when nothing
// counts. services: lead.json services (with salesRep and initialAmount).
// The base is the first appointment's price when it has one (Daniel, Dec 8,
// 2026: the office takes a One Time Service or WDIR credit off that price by
// hand, so it's what's left after the credit), else the service's initial
// fee.
function commissionEstimate({ services, createdBy }, payroll) {
  const norm = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  const never = new Set([...(payroll.noCommissionCategories || []), ...(payroll.excludedCategories || [])].map(norm));
  const reps = payroll.officeReps || [];
  const findRep = (r) => (r?.employeeId && reps.find((x) => String(x.id) === String(r.employeeId))) || (r?.name && reps.find((x) => [x.fullName, x.first, x.name].some((n) => n && norm(n) === norm(r.name)))) || null;
  const byRep = new Map();
  for (const s of services || []) {
    const appt = s.appointmentPrice == null || s.appointmentPrice === '' ? null : Number(s.appointmentPrice);
    const base = Number.isFinite(appt) ? appt : Number(s.initialAmount);
    if (!s.booked || never.has(norm(s.category)) || !(base > 0)) continue;
    const rep = findRep(s.salesRep) || (createdBy?.person ? findRep({ employeeId: createdBy.employeeId, name: createdBy.name }) : null);
    const key = rep ? rep.id : `unknown:${s.salesRep?.name || ''}`;
    if (!byRep.has(key)) byRep.set(key, { rep, repName: rep?.first || s.salesRep?.name || null, services: [] });
    const amount = Math.round(base * payroll.officeRate * 100) / 100;
    const fee = Number(s.initialAmount) || null;
    byRep.get(key).services.push({ category: s.category, initialFee: fee, ...(fee && base < fee ? { appointmentPrice: base } : {}), commission: amount });
  }
  if (!byRep.size) return null;
  return {
    rate: payroll.officeRate,
    reps: [...byRep.values()].map(({ rep, repName, services: list }) => ({
      name: repName,
      slackUserId: rep && !rep.noDm ? rep.slack || null : null,
      // Daniel isn't DMed (payroll's noDm); a rep with no Slack ID is named in Daniel's copy instead.
      dm: Boolean(rep && !rep.noDm && rep.slack),
      ...(rep?.noDm ? { skip: 'owner, no DM' } : !rep ? { skip: 'not in payroll officeReps' } : !rep.slack ? { skip: 'no Slack ID' } : {}),
      services: list,
      total: Math.round(list.reduce((a, x) => a + x.commission, 0) * 100) / 100,
    })),
  };
}

// Calls with a real conversation (inbound answered, or outbound that
// connected long enough to talk).
function isConversation(c) {
  if (c.direction === 'inbound') return c.answered === true && (c.talkSec || 0) >= MIN_TALK_SEC;
  return c.direction === 'outbound' && (c.talkSec || 0) >= MIN_TALK_SEC;
}

// The call the customer record came out of: the longest one in progress (or
// just finished) when the record was created; else the latest one before
// it; else (a callback after the record was made) the first one after.
function pickMainCall(calls, createdMs) {
  if (!calls.length) return null;
  const around = calls.filter((c) => c.startMs <= createdMs + 2 * 60000 && c.endMs + 20 * 60000 >= createdMs);
  if (around.length) return [...around].sort((a, b) => (b.talkSec || 0) - (a.talkSec || 0) || b.startMs - a.startMs)[0];
  const before = calls.filter((c) => c.startMs <= createdMs).sort((a, b) => b.startMs - a.startMs);
  if (before.length) return before[0];
  return [...calls].sort((a, b) => a.startMs - b.startMs)[0];
}

// Where the history starts: 24 hours before the record, or the same time on
// the previous business day if that's earlier, so a Monday record still sees
// Friday's calls and the weekend (and the day after a holiday sees the day
// before it).
function historyStart(createdMs, hours = 24) {
  const { date, hour, minute } = cal.toEastern(createdMs);
  const prevBusiness = cal.easternToMs(cal.previousBusinessDay(date), `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`);
  return Math.min(createdMs - hours * 3600000, prevBusiness);
}

function staffName(ext, config) {
  return ext ? config.staff[ext]?.name || null : null;
}

// Who signs (Daniel, Oct 27): the person on the main call; when there's
// none, whoever called them back, else whose voicemail box they left a
// message in, else whoever at the office created the record. Only office
// staff sign. Returns { name, reason } or null. A short outbound main call
// can be a voicemail greeting, so it reads "called them", not "talked".
// For a service added to an existing account with no call, the service's
// primary sales rep (salesRepName, an office first name) signs last.
function pickSigner({ main, mainStaff, written = null, calls = [], voicemails = [], createdBy, salesRepName = null }, config) {
  if (mainStaff) return { name: mainStaff, reason: main?.direction === 'outbound' ? 'called them (main call)' : 'took their call (main call)' };
  // No call, but they texted or emailed back and forth with someone at the
  // office (Daniel, Dec 16): that person signs.
  if (written?.staff) return { name: written.staff, reason: `${written.channel === 'email' ? 'emailed' : written.channel === 'text' ? 'texted' : 'texted and emailed'} with them` };
  const latest = (list) => [...list].sort((a, b) => b.at - a.at)[0];
  const callback = latest(calls.filter((c) => c.direction === 'outbound' && staffName(c.agent, config)).map((c) => ({ at: c.startMs, name: staffName(c.agent, config) })));
  if (callback) return { name: callback.name, reason: 'called them back' };
  const box = latest(voicemails.filter((v) => staffName(v.mailboxExt, config)).map((v) => ({ at: v.at, name: staffName(v.mailboxExt, config) })));
  if (box) return { name: box.name, reason: 'their voicemail went to this mailbox' };
  const office = new Set(Object.values(config.staff).map((x) => x.name));
  if (createdBy?.person && office.has(createdBy.name)) return { name: createdBy.name, reason: 'created the record' };
  if (salesRepName && office.has(salesRepName)) return { name: salesRepName, reason: "the service's sales rep" };
  return null;
}

// What happened on a call, in plain words. Outbound talk time includes the
// ring, so a short one means nobody picked up.
function callOutcome(c, config) {
  const who = staffName(c.agent, config) || 'the office';
  if (c.direction === 'outbound') {
    return isConversation(c) ? `${who} called them (${cal.formatDuration(c.talkSec || 0)})` : `${who} called them, no answer`;
  }
  if (c.answered) return `they called, ${who} answered (${cal.formatDuration(c.talkSec || 0)})`;
  return `they called, nobody answered: ${OUTCOME_TEXT[c.outcome] || 'missed'}`;
}

function callSummary(c, config, transcript) {
  return {
    callId: c.id,
    direction: c.direction,
    start: cal.easternIso(c.startMs),
    end: cal.easternIso(c.endMs),
    talkSec: c.talkSec || 0,
    outcome: callOutcome(c, config),
    conversation: isConversation(c),
    staff: staffName(c.agent, config) || staffName(transcript?.ext, config),
    transcriptFrom: transcript?.source || null,
    summary: transcript?.summary || null,
  };
}

// A Communications entry's content as plain text. Emails sent from
// Briostack carry the whole HTML page after an "Email Body" line.
function noteText(content, max = 1500) {
  const raw = String(content || '').replace(/\r\n/g, '\n');
  const at = raw.search(/<!DOCTYPE|<html/i);
  const text = at >= 0 ? `${raw.slice(0, at).trim()}\n${htmlToText(raw.slice(at))}` : raw;
  return text.replace(/[ \t]+\n/g, '\n').trim().slice(0, max);
}

const stamp = (ms) => `${cal.formatDay(ms)} ${cal.formatTime(ms)}`;

// An office first name ("Daniel") from a Briostack username ("DanielWilde")
// or an email From name ("Shelley at Catchy Pest Solutions"). Only office
// staff (config.staff) count: a tech's text isn't the office's conversation.
function officeStaffFromLabel(label, config) {
  const l = String(label || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!l) return null;
  const hit = Object.values(config.staff).find((x) => l.startsWith(String(x.name).toLowerCase()));
  return hit ? hit.name : null;
}

// A written conversation (Daniel, Dec 16): the customer texted or emailed
// us AND someone at the office texted or emailed them, in the history
// window. Existing customers often add a plan this way with no phone call.
// Returns { channel: 'text'|'email'|'text and email', staff, lastFromCustomer,
// lastFromOffice } (staff = the office person who last wrote to them, or
// null when it can't be told) or null.
function writtenConversation(notes, config) {
  const msgs = notes.filter((n) => n.type === 'text' || n.type === 'email');
  const fromCustomer = msgs.filter((n) => n.inbound);
  const fromOffice = msgs.filter((n) => !n.inbound && n.by && n.by !== 'system');
  if (!fromCustomer.length || !fromOffice.length) return null;
  const types = new Set([...fromCustomer, ...fromOffice].map((n) => n.type));
  const named = fromOffice.map((n) => ({ at: n.at, name: officeStaffFromLabel(n.by, config) || (n.type === 'email' ? officeStaffFromLabel(signatureName(n.text), config) : null) })).filter((x) => x.name);
  const latest = (list) => Math.max(...list.map((n) => n.at || 0));
  return {
    channel: types.size > 1 ? 'text and email' : [...types][0],
    staff: named.length ? named.sort((a, b) => b.at - a.at)[0].name : null,
    lastFromCustomer: cal.easternIso(latest(fromCustomer)),
    lastFromOffice: cal.easternIso(latest(fromOffice)),
  };
}

// The sign-off line of an email ("Thanks,\nShelley\nCatchy Pest ..."): the
// first short line after a closing word, or null.
function signatureName(text) {
  const lines = String(text || '').split('\n').map((x) => x.trim()).filter(Boolean);
  const i = lines.findIndex((x) => /^(thanks|thank you|best|regards|sincerely|cheers|-|—)[,!.]?\s*$/i.test(x));
  const line = i >= 0 ? lines[i + 1] : null;
  return line && line.length <= 30 ? line : null;
}

// The transcript file: everything we know about this customer from the last
// day, oldest first so the newest is last. Calls (with transcripts),
// voicemails, entries the office logged on the Communications tab, texts the
// customer sent, and open tasks.
function historyText({ calls, mainId, transcripts, voicemails = [], notes = [], tasks = [] }, config) {
  const events = [];
  for (const c of calls) {
    const t = transcripts.get(c.id);
    const head = `=== ${stamp(c.startMs)}: ${callOutcome(c, config)}${c.id === mainId ? ' (main call)' : ''} ===`;
    const body = t ? `Summary: ${t.summary || '(none)'}\n\nTranscript:\n${t.transcription}` : isConversation(c) ? '(no transcript yet)' : '';
    events.push({ at: c.startMs, text: body ? `${head}\n${body}` : head });
  }
  for (const v of voicemails) {
    events.push({ at: v.at, text: `=== ${stamp(v.at)}: voicemail they left${v.mailbox ? ` for ${v.mailbox}` : ''} ===\n${v.transcription || '(no transcription)'}` });
  }
  for (const n of notes) {
    const who = n.inbound ? `${n.type === 'email' ? 'email' : 'text'} from the customer` : n.type === 'note' ? `note logged by ${n.by}` : `${n.type} ${n.by} sent`;
    const where = n.source === 'gmail' ? 'office@ email' : 'Briostack Communications';
    events.push({ at: n.at, text: `=== ${stamp(n.at)}: ${who} (${where}) ===\n${n.subject ? `${n.subject}\n` : ''}${n.text}` });
  }
  const sorted = events.sort((a, b) => a.at - b.at).map((e) => e.text);
  const taskText = tasks.map((x) => `=== Open Briostack task: ${x.title} ===\n${x.description || '(no description)'}`);
  return `${[...sorted, ...taskText].join('\n\n')}\n`;
}

module.exports = {
  LOG_PREFIX,
  SCRATCHED,
  customerIdFromPayload,
  serviceIdFromPayload,
  eventFromPayload,
  initiatorFromPayload,
  skippedCategory,
  BATCH_MS,
  splitServices,
  accountInfo,
  customerInfo,
  pickMobile,
  formatAddress,
  alreadySent,
  creationMs,
  servicesInfo,
  serviceInstructions,
  salesRep,
  commissionEstimate,
  timeWindow,
  isConversation,
  pickMainCall,
  historyStart,
  callOutcome,
  pickSigner,
  callSummary,
  historyText,
  noteText,
  staffName,
  officeStaffFromLabel,
  writtenConversation,
  signatureName,
};
