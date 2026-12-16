#!/usr/bin/env node
// Step 1 of the new-customer follow-up (ROUTINE_PROMPT.md).
//
//   node prepare.js --payload $S/payload.json --out $S
//
// Reads the Briostack webhook payload (WHEVENT_SERVICE_CREATE since Dec 8,
// 2026, for new and existing customers; WHEVENT_CUSTOMER_CREATE still
// works), then checks every 2 minutes (stopping
// by 9 minutes) until the customer's call transcript is in and a service is
// on the record. Writes $S/lead.json (and $S/transcript.txt) and prints
// exactly one status line:
//   skipped_category | already_sent | service_removed | no_call | no_contact | waiting | ready | error: ...
// A service-create run is about the triggering service and any created with
// it (lead.BATCH_MS); the rest of the account is listed as otherServices.
//
// Run it again with the same --out to keep waiting: it remembers the ATS
// feed position and run count in $S/prepare-state.json. A re-run after a
// "ready" with booked false waits up to 9 minutes for a booked service to
// appear (ROUTINE_PROMPT Step 2, item 4).
//
// Testing options: --once (one check, no waiting), --as-of ISO (treat that
// moment as "now" for the call search, e.g. for a customer from last week).
require('./lib/proxy');
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, parseArgs, requireEnv } = require('./lib/env');
const { createBriostack, parseAtsCommunication } = require('./lib/briostack');
const google = require('./lib/google');
const { parseVoicemailEmail, voicemailQuery, subjectPhone } = require('./lib/voicemail');
const { emailQuery, parseThreadEmail } = require('./lib/emailThread');
const lead = require('./lib/lead');
const { schedule } = require('./lib/schedule');
const cal = require('../src/callReview/calendar');
const officeConfig = require('../src/callReview/config');
const payrollConfig = require('../payroll/config.json');
const { createAtsClient } = require('../src/callReview/atsClient');
const { groupCalls, classifyCall } = require('../src/callReview/callAnalysis');

const MIN = 60000;
// A second call's transcript is worth waiting for only this long after it
// ended (the slowest seen in testing took 15.7 minutes).
const OTHER_CALL_WAIT_MS = 20 * MIN;
// Briostack's copy of an ATS call is dated at the call start.
const COMM_MATCH_MS = 3 * MIN;
// An existing customer's account holds years of texts: only the last 14
// days of Communications entries go in the history (enough to include, say,
// the inspection-findings quote that led to the new service). A new
// customer's history uses the normal window.
const EXISTING_NOTES_DAYS = 14;
// Before giving up with no_contact, give the office time to finish typing.
const NO_CONTACT_AFTER_MS = 5 * MIN;

let printed = false;
function finish(status) {
  if (printed) return;
  printed = true;
  process.stdout.write(`${status}\n`);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function main() {
  const startedAt = Date.now();
  const args = parseArgs(process.argv.slice(2), { values: ['payload', 'out', 'as-of'], flags: ['once'] });
  if (!args.payload || !args.out) throw new Error('usage: prepare.js --payload payload.json --out DIR');
  const config = loadConfig();
  const t = config.timing;
  const out = path.resolve(args.out);
  fs.mkdirSync(out, { recursive: true });
  const asOfMs = args['as-of'] ? Date.parse(args['as-of']) : null;
  if (args['as-of'] && !Number.isFinite(asOfMs)) throw new Error('--as-of must be an ISO date/time');
  const clockOffset = asOfMs ? asOfMs - startedAt : 0;
  const now = () => Date.now() + clockOffset;

  const rawPayload = fs.readFileSync(args.payload, 'utf8');
  const triggerServiceId = lead.serviceIdFromPayload(rawPayload);
  const event = lead.eventFromPayload(rawPayload);
  const initiatorId = lead.initiatorFromPayload(rawPayload);

  // Categories that never get a follow-up (config.skipCategories, e.g.
  // Remediation & Specialty Services): stop before any API call.
  if (lead.skippedCategory(rawPayload, config.skipCategories)) {
    fs.writeFileSync(path.join(out, 'lead.json'), `${JSON.stringify({ status: 'skipped_category', category: lead.skippedCategory(rawPayload, config.skipCategories), customer: { id: lead.customerIdFromPayload(rawPayload) } }, null, 2)}\n`);
    finish('skipped_category');
    return;
  }

  const statePath = path.join(out, 'prepare-state.json');
  const state = readJson(statePath, { runs: 0, feedCursor: null, feedStartMs: null, comms: {}, feed: {} });
  state.voicemails = state.voicemails || {};
  state.notes = state.notes || {};
  state.runs += 1;
  const waitForBooked = Boolean(state.waitForBooked || (state.lastStatus === 'ready' && state.lastBooked === false));
  state.waitForBooked = waitForBooked;

  const env = requireEnv(['ATS_USERNAME', 'ATS_PASSWORD']);
  const brio = createBriostack();
  let customerId = lead.customerIdFromPayload(rawPayload);
  if (!customerId && triggerServiceId) customerId = String((await brio.getServiceById(triggerServiceId))?.customerId || '') || null;
  if (!customerId) throw new Error('payload has no customer ID');
  const ats = createAtsClient({ username: env.ATS_USERNAME, password: env.ATS_PASSWORD, customerId: officeConfig.atsCustomerId });

  const writeLead = (data) => {
    fs.writeFileSync(path.join(out, 'lead.json'), `${JSON.stringify(data, null, 2)}\n`);
    fs.writeFileSync(statePath, `${JSON.stringify(state)}\n`);
  };

  // Transcripts we already have, by ATS call ID: { summary, transcription, ext, source }.
  const transcripts = new Map();

  // Who created the record (from the payload). Office staff map from
  // src/callReview/config.js; anyone else is looked up once. "Leads Nurture"
  // (website and Google leads) isn't a person.
  async function whoCreated() {
    if (!initiatorId) return null;
    if (state.createdBy && state.createdBy.employeeId === initiatorId) return state.createdBy;
    const staff = Object.values(officeConfig.staff).find((x) => String(x.briostackEmployeeId) === initiatorId);
    let name = staff?.name || null;
    if (!name) {
      const e = (await brio.listEmployees().catch(() => [])).find((x) => String(x.employeeId) === initiatorId);
      name = e ? [e.firstName, e.lastName].map((x) => String(x || '').trim()).filter(Boolean).join(' ') : null;
    }
    const automatic = (config.automaticEmployeeIds || []).includes(initiatorId);
    state.createdBy = { employeeId: initiatorId, name, person: !automatic };
    return state.createdBy;
  }

  // An office first name ("Steve") for a service's sales rep, by Briostack employee ID.
  const officeName = (rep) => (rep?.employeeId && Object.values(officeConfig.staff).find((x) => String(x.briostackEmployeeId) === String(rep.employeeId))?.name) || null;

  async function check() {
    const nowMs = now();
    const customer = await brio.getCustomer(customerId);
    if (!customer || !customer.customerId) throw new Error(`customer ${customerId} not found in Briostack`);
    const info = lead.customerInfo({ ...customer, customerId: customer.customerId || customerId });

    const [services, appointments] = [await brio.getServices(customerId), await brio.getAppointments(customerId)];
    // A service-create run is anchored on the triggering service: its
    // creation time stands in for the record's, and only follow-ups logged
    // since then count as already sent.
    const trigger = triggerServiceId ? services.find((x) => String(x.serviceId) === triggerServiceId) || null : null;
    const triggerMs = trigger ? Date.parse(trigger.createdDate) : NaN;
    if (trigger && (lead.SCRATCHED.has(trigger.statusId) || trigger.cancelDate)) return { status: 'service_removed', info };
    if (trigger && lead.skippedCategory(trigger, config.skipCategories)) return { status: 'skipped_category', info };

    const comms = await brio.listCommunications(customerId);
    if (lead.alreadySent(comms, Number.isFinite(triggerMs) ? triggerMs : null)) return { status: 'already_sent', info };

    const { batch, others } = lead.splitServices(services, triggerServiceId);
    const account = triggerServiceId ? lead.accountInfo(others, config.notBookedCategories) : { existingCustomer: false, customerSince: null, otherServices: [] };
    // Each service's detail record: the office's initial and regular
    // instructions and the primary sales rep (re-read every check, since the
    // rep may still be typing them).
    const details = {};
    for (const s of batch) details[s.serviceId] = await brio.getService(customerId, s.serviceId).catch(() => null);
    const svc = lead.servicesInfo(batch, appointments, config.notBookedCategories, details);
    const createdMs = Number.isFinite(triggerMs) ? triggerMs : lead.creationMs(customer.dateAcquired, services, appointments) ?? nowMs;
    info.createdAt = cal.easternIso(createdMs);

    // Every call with this customer's number, in or out, from the 24 hours
    // before the record was created (back to the previous business day over
    // a weekend or holiday): missed calls and unanswered callbacks too. Only
    // real conversations get transcripts.
    const windowStart = lead.historyStart(createdMs, t.historyHours || 24);
    // An ATS outage (Dec 16: "ATS auth failed: 502") doesn't stop the run:
    // the calls are unknown this check (atsError), everything else is still
    // gathered, and the status stays waiting so the next check tries again.
    let atsError = null;
    let legs = [];
    try {
      legs = await ats.searchCalls(windowStart, nowMs + MIN);
    } catch (err) {
      atsError = String(err.message || err).slice(0, 160);
    }
    const allCalls = groupCalls(legs)
      .map((c) => classifyCall(c, officeConfig))
      .filter((c) => c.direction !== 'internal' && info.phones10.includes(c.phone) && c.startMs <= nowMs);
    const calls = allCalls.filter(lead.isConversation);
    const recent = calls.filter((c) => c.startMs >= createdMs - t.callLookbackHours * 60 * MIN);
    const main = lead.pickMainCall(recent, createdMs);

    // Transcripts: Briostack's copy first, then the ATS feed.
    for (const m of comms.filter((x) => x.communicationTypeId === 'PHONE_COMMUNICATION' && x.createdBy === 'system')) {
      if (!state.comms[m.communicationId]) {
        const d = await brio.getCommunication(customerId, m.communicationId);
        const parsed = parseAtsCommunication(d?.content);
        state.comms[m.communicationId] = parsed ? { ...parsed, dateMs: Date.parse(m.date) } : { none: true };
      }
    }
    // Each Briostack copy goes to the call closest to its date, one to one
    // (two calls minutes apart must not share a transcript). ATS labels its
    // copies "Incoming Call" even for outbound calls, so only time is used.
    transcripts.clear();
    const pairs = [];
    for (const c of calls) {
      for (const [cid, x] of Object.entries(state.comms)) {
        const dt = x.none ? Infinity : Math.abs(x.dateMs - c.startMs);
        if (dt <= COMM_MATCH_MS) pairs.push({ c, cid, x, dt });
      }
    }
    const usedComms = new Set();
    for (const p of pairs.sort((a, b) => a.dt - b.dt)) {
      if (transcripts.has(p.c.id) || usedComms.has(p.cid)) continue;
      usedComms.add(p.cid);
      transcripts.set(p.c.id, { ...p.x, source: 'briostack' });
    }
    for (const c of calls) {
      if (!transcripts.has(c.id) && state.feed[c.id]) transcripts.set(c.id, { ...state.feed[c.id], source: 'ats' });
    }
    const missing = calls.filter((c) => !transcripts.has(c.id));
    if (missing.length && !atsError) try {
      // The feed's call_time can be a little before the call's first leg.
      const earliest = Math.min(...missing.map((c) => c.startMs)) - 15 * MIN;
      let rows;
      if (state.feedCursor == null || earliest < state.feedStartMs) {
        const r = await ats.searchTranscripts(earliest);
        rows = r.transcripts;
        state.feedCursor = r.headId;
        state.feedStartMs = earliest;
      } else {
        const r = await ats.transcriptsAfter(state.feedCursor);
        rows = r.transcripts;
        state.feedCursor = r.cursor;
      }
      const wanted = new Set(missing.map((c) => c.id));
      for (const row of rows) {
        if (!wanted.has(row.cdr_id)) continue;
        state.feed[row.cdr_id] = { summary: row.summary || '', transcription: row.transcription || '', ext: null };
        transcripts.set(row.cdr_id, { ...state.feed[row.cdr_id], source: 'ats' });
      }
    } catch (err) {
      atsError = String(err.message || err).slice(0, 160);
    }

    // Voicemails they left (ATS emails a transcription to office@), entries
    // the office logged or the customer texted on the Communications tab,
    // and open Briostack tasks. None of these hold up a run.
    let voicemailError = null;
    try {
      // Subjects first; only this customer's emails are downloaded in full.
      for (const id of await google.listMessages(voicemailQuery(windowStart - 10 * MIN), 300, { includeSpamTrash: true })) {
        if (state.voicemails[id]) continue;
        const phone = subjectPhone((await google.getMessage(id, { subjectOnly: true })).subject);
        state.voicemails[id] = phone && !info.phones10.includes(phone) ? { none: true } : parseVoicemailEmail(await google.getMessage(id)) || { none: true };
      }
    } catch (err) {
      voicemailError = String(err.message || err).slice(0, 160);
    }
    const voicemails = Object.values(state.voicemails)
      .filter((v) => !v.none && info.phones10.includes(v.phone10) && v.at >= windowStart - 10 * MIN && v.at <= nowMs)
      .sort((a, b) => a.at - b.at);

    const notesStart = account.existingCustomer ? createdMs - EXISTING_NOTES_DAYS * 24 * 60 * MIN : windowStart - 10 * MIN;
    for (const m of comms) {
      if (Date.parse(m.date) < notesStart) continue;
      const inbound = /receiv/i.test(String(m.status || m.statusId || ''));
      const byOffice = m.createdBy && m.createdBy !== 'system';
      if (!(inbound || byOffice) || lead.alreadySent([m]) || state.notes[m.communicationId]) continue;
      const d = await brio.getCommunication(customerId, m.communicationId).catch(() => null);
      state.notes[m.communicationId] = {
        at: Date.parse(m.date),
        inbound,
        by: m.createdBy,
        type: m.communicationTypeId === 'SMS' ? 'text' : m.communicationTypeId === 'EMAIL_COMMUNICATION' ? 'email' : 'note',
        subject: inbound ? '' : String(m.subject || '').trim(),
        text: lead.noteText(d?.content),
        source: 'briostack',
      };
    }
    // Emails with the customer in the office@ inbox (Daniel, Dec 16): an
    // existing customer often adds a plan over email with no call. Each is
    // downloaded once. If Gmail can't be read, emailError says why.
    state.emails = state.emails || {};
    let emailError = null;
    if (info.email) {
      try {
        for (const id of await google.listMessages(emailQuery(info.email, notesStart), 40, { includeSpamTrash: true })) {
          if (!state.emails[id]) state.emails[id] = parseThreadEmail(await google.getMessage(id), info.email);
        }
      } catch (err) {
        emailError = String(err.message || err).slice(0, 160);
      }
    }
    const notes = [...Object.values(state.notes), ...Object.values(state.emails)]
      .filter((n) => !(n.at < notesStart) && !(n.at > nowMs))
      .sort((a, b) => a.at - b.at);
    // They texted or emailed back and forth with the office: that exchange is
    // the conversation when there's no call.
    const written = lead.writtenConversation(notes, officeConfig);

    // The list is re-read each check (a task can be added after the record);
    // each task's description is fetched once.
    state.taskDetails = state.taskDetails || {};
    const open = await brio.listOpenTasks().catch(() => null);
    if (open) {
      state.tasks = [];
      for (const x of open.filter((x) => String(x.party?.partyId) === String(customerId))) {
        if (!(x.taskId in state.taskDetails)) state.taskDetails[x.taskId] = String((await brio.getTask(x.taskId).catch(() => null))?.description || '').trim();
        state.tasks.push({ title: x.title, description: state.taskDetails[x.taskId], created: x.createdDate });
      }
    }
    state.tasks = state.tasks || [];

    // What we're still waiting for.
    const waitingFor = [];
    if (atsError) waitingFor.push(`the ATS phone system (${atsError})`);
    else if (!main && !written) waitingFor.push('a call with this phone number');
    else if (main && !transcripts.has(main.id)) waitingFor.push('the call transcript');
    for (const c of recent) {
      if (main && c.id !== main.id && !transcripts.has(c.id) && nowMs - c.endMs < OTHER_CALL_WAIT_MS) waitingFor.push(`the transcript of the ${cal.formatTime(c.startMs)} call`);
    }
    if (triggerServiceId && !trigger) waitingFor.push(`service ${triggerServiceId} on the record`);
    else if (!svc.services.length) waitingFor.push('a service on the record');
    if (waitForBooked && !svc.booked) waitingFor.push('a booked service (re-check)');

    const mainT = main ? transcripts.get(main.id) : null;
    const staff = main ? lead.staffName(main.agent, officeConfig) || lead.staffName(mainT?.ext, officeConfig) : null;
    // transcript.txt holds the whole last day (calls, voicemails, notes,
    // texts, tasks); the summary is the main call's.
    let transcript = null;
    if (allCalls.length || voicemails.length || notes.length || state.tasks.length) {
      const file = path.join(out, 'transcript.txt');
      fs.writeFileSync(file, lead.historyText({ calls: allCalls, mainId: main?.id, transcripts, voicemails, notes, tasks: state.tasks }, officeConfig));
      transcript = { summary: mainT?.summary || null, path: file };
    }

    const createdBy = await whoCreated();
    const { contactMethodIds, phones10, ...customerOut } = info;
    const data = {
      customer: customerOut,
      trigger: { event, serviceId: triggerServiceId },
      ...account,
      // The services this follow-up is about (send.js turns on "collect
      // signature" for these only).
      serviceIds: svc.services.map((x) => x.serviceId),
      services: svc.services,
      booked: svc.booked,
      commercial: svc.commercial,
      call: main ? { staff, start: cal.easternIso(main.startMs), end: cal.easternIso(main.endMs), direction: main.direction, talkSec: main.talkSec || 0, callId: main.id } : null,
      calls: allCalls.map((c) => lead.callSummary(c, officeConfig, transcripts.get(c.id))),
      voicemails: voicemails.map((v) => ({ at: cal.easternIso(v.at), mailbox: v.mailbox, staff: lead.staffName(v.mailboxExt, officeConfig), transcription: v.transcription })),
      notes: notes.map((n) => ({ at: cal.easternIso(n.at), from: n.inbound ? 'customer' : n.by, type: n.type, subject: n.subject, text: n.text })),
      tasks: state.tasks,
      written,
      ...(atsError ? { atsError } : {}),
      ...(voicemailError ? { voicemailError } : {}),
      ...(emailError ? { emailError } : {}),
      transcript,
      createdBy,
      commission: lead.commissionEstimate({ services: svc.services, createdBy }, payrollConfig),
      signer: lead.pickSigner({ main, mainStaff: staff, written, calls: allCalls, voicemails, createdBy, salesRepName: officeName(svc.services.find((x) => x.serviceId === triggerServiceId)?.salesRep || svc.services[0]?.salesRep) }, officeConfig),
      schedule: (({ textSendAt, closeDays }) => ({ textSendAt, closeDays }))(
        schedule(Date.now(), { createdByStaff: Boolean(createdBy?.person), quiet: config.textQuietHours }),
      ),
      contactMethodIds,
      waitingFor,
    };

    if (!info.mobile && !info.email) {
      if (nowMs - createdMs >= NO_CONTACT_AFTER_MS) return { status: 'no_contact', data };
      data.waitingFor.push('a phone number or email');
      return { status: 'waiting', data };
    }
    // A written conversation stands in for the call; with ATS down, whether
    // there was a call is unknown, so keep waiting instead.
    if (!main && !written && !atsError && nowMs - createdMs >= t.noCallAfterMinutes * MIN) return { status: 'no_call', data };
    if (waitingFor.length) return { status: 'waiting', data };
    return { status: 'ready', data };
  }

  const stopBy = startedAt + t.stopByMinutes * MIN;
  const every = t.checkEveryMinutes * MIN;
  // Hard stop: whatever happens, print by 9 minutes.
  const watchdog = setTimeout(() => {
    finish('waiting');
    process.exit(0);
  }, stopBy - startedAt);

  let result;
  let longestCheck = 30000;
  for (let checkStart = Date.now(); ; ) {
    result = await check();
    longestCheck = Math.max(longestCheck, Date.now() - checkStart);
    if (result.status !== 'waiting' || args.once) break;
    const next = checkStart + every;
    if (next + longestCheck + 15000 > stopBy) break;
    await new Promise((r) => setTimeout(r, Math.max(0, next - Date.now())));
    checkStart = Date.now();
  }
  clearTimeout(watchdog);

  state.lastStatus = result.status;
  state.lastBooked = result.data ? result.data.booked : null;
  if (result.data) writeLead({ status: result.status, run: state.runs, checkedAt: cal.easternIso(Date.now()), ...result.data });
  else writeLead({ status: result.status, run: state.runs, checkedAt: cal.easternIso(Date.now()), customer: { id: customerId, name: result.info?.name || null } });
  finish(result.status);
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      finish(`error: ${String(err.message || err).replace(/\s+/g, ' ').slice(0, 200)}`);
      process.exit(1);
    });
}
