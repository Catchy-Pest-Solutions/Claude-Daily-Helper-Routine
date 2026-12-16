#!/usr/bin/env node
// The technician route DMs for the daily summary (ROUTINE_PROMPT.md Step 7;
// Daniel, Dec 7, 2026: replaces the #catchy-company briefing).
//
//   node daily-summary/tech-route.js --out $S [--date YYYY-MM-DD] [--no-sheet]
//
// Reads today's Briostack schedule, every trapping job's visit history, the
// services of every customer on a tech's route (and every trapping
// customer), and the Inspection Findings Leads sheet. Writes
// $S/tech-route.json and prints one JSON line. Sends nothing: the routine
// sends each tech's `texts` as direct messages from Daniel.
//
// Each tech's DM lists their stops in route order (Briostack's
// scheduledTime), one stop per customer and address, with the services,
// initial visits, arrival windows, trap day counts (LAST DAY wording) and
// the inspection findings they can still post there, with the bonus
// (version 2.0, inspection-findings/config.json, techList findings). A
// finding is left out when:
//   - the customer has an active or pending plan that covers it (Signature,
//     Critter Control incl. trapping, TermiteShield; Catchy Club covers all
//     three), or today's visit is for that plan;
//   - an inspection findings quote for that plan is still open (the sheet's
//     "quoted" row, 90-day "Credit good through" not passed);
//   - encapsulation: the home was sent to the office for an in-person visit
//     within config.upsells.encapsulation.repeatDays (180).
// Encapsulation isn't covered by any plan. Every finding pays the same on
// every visit (the 1.5x on Inspection and One Time visits ended Dec 8).
//
// Weekly minimum (Daniel, Dec 8, 2026; from the week starting Thu Dec 10):
// the DM's header says how many counted findings the tech has this pay
// week (Thursday on, from the Leads sheet) and how many more they need to
// stay at 3 a day for the days worked so far, today included
// (inspection-findings/lib/minimum.js).
//
// Remediation (Daniel, Dec 16, 2026): at an Inspection and Quote stop, a
// rep with the quote app (Joey, Aaron, Steve H) gets a link that opens
// that customer in the app (their own key plus the customer ID). On a remediation crew day (a 12509 Initial appointment), the tech
// gets the job's full crew work order as its own message after the route
// (from the sold quote record in Drive, remediation-quote/lib/scope.js).
//
// tech-route.json also carries what the rest of the routine needs, so it
// doesn't call Briostack again: trapJobs (Step 4 day counts, last-day and
// setup-day flags, unclosed past visits) and services (Reference D, per
// customer).
require('../lead-followup/lib/proxy');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs, requireEnv } = require('../lead-followup/lib/env');
const cal = require('../src/callReview/calendar');
const sheet = require('../inspection-findings/lib/sheet');
const pricing = require('../inspection-findings/lib/pricing');
const { loadConfig } = require('../inspection-findings/lib/common');
const M = require('../inspection-findings/lib/minimum');
const rqDrive = require('../remediation-quote/lib/drive');
const rqScope = require('../remediation-quote/lib/scope');
const RQ_CONFIG = require('../remediation-quote/config.json');

// Field technicians in briefing order (ROUTINE_PROMPT.md Part 1).
const TECHS = [
  { id: '15783', name: 'Aaron W.', first: 'Aaron', slack: 'U09NRTFNAG2' },
  { id: '17047', name: 'Steve H.', first: 'Steve', slack: 'U0A6N1FUYG3' },
  { id: '17829', name: 'Dustin M.', first: 'Dustin', slack: 'U0B4DP8PJ59' },
  { id: '17907', name: 'Max R.', first: 'Max', slack: 'U0B73RK14N4' },
  { id: '15724', name: 'Sidney M.', first: 'Sidney', slack: 'U0BCZ2CK6PN' },
  { id: '19570', name: 'Joey J.', first: 'Joey', slack: 'U0C6QBF7491' },
];
const TRAPPING = '11004';
const OPEN = 'SVC_TICK_ACTIVE';
const DONE = new Set(['SVC_TICK_COMPLETED', 'SVC_TICK_RESOLVED', 'SVC_TICK_SUBMITTED']);
const NOT_HAPPENING = new Set(['SVC_TICK_CANCELLED', 'SVC_TICK_SKIPPED', 'SVC_TICK_DEACTIVATED']);
const PLAN_STATUSES = new Set(['CSC_ACTIVE', 'CSC_PENDING']); // Daniel, Dec 7: a pending plan blocks findings too
const SHORT_CATEGORY = {
  GPCONETIME: 'HomeShield Signature',
  RODENT: 'HomeShield Critter',
  TERMSRV: 'Termite',
  BEDBUGSRV: 'Bed Bug',
  11004: 'Wildlife/Rodent',
  12501: 'Inspection',
  12504: 'One Time',
  12505: 'Mosquito Plus',
  12509: 'Remediation',
};
const REMEDIATION = '12509';
const INSPECTION_QUOTE_TYPE = '13028';
const MAX_CHARS = 3500; // Slack's message limit is 5000 per text; leave room

const s = (v) => (v === null || v === undefined || String(v).trim().toLowerCase() === 'null' ? '' : String(v).trim());
const cat = (a) => s(a.serviceCategoryId);
const customerName = (a) => [s(a.customerFirstName), s(a.customerLastName)].filter(Boolean).join(' ').replace(/\s+/g, ' ') || `Customer ${a.customerId}`;
const shortCategory = (a) => SHORT_CATEGORY[cat(a)] || s(a.serviceCategoryName) || cat(a);
const normAddr = (sa) => [sa?.address, sa?.city, sa?.stateOrProvince, sa?.postalCode].map((x) => s(x).toLowerCase().replace(/[.,;]+$/g, '').replace(/\s+/g, ' ')).join('|');
const streetCity = (sa) => [s(sa?.address), s(sa?.city)].filter(Boolean).join(', ');
const mapsUrl = (sa) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent([s(sa?.address), s(sa?.city), [s(sa?.stateOrProvince), s(sa?.postalCode)].filter(Boolean).join(' ')].filter(Boolean).join(', '))}`;
const isInitial = (a) => /^initial( \/ one time visit)?$/i.test(s(a.appointmentTypeName));
const isPlaceHolder = (a) => /^place ?holder$/i.test(s(a.appointmentTypeName));
const techOf = (a) => s(a.primaryTechnicianId);

// "14:00:00" -> "2:00 PM"
function clock(hms) {
  const [h, m] = s(hms).split(':').map(Number);
  if (Number.isNaN(h)) return '';
  return `${h % 12 || 12}:${String(m || 0).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
const money = (n) => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`);
const longDay = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' });
const shortDay = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });

// Step 4 of the routine for one trapping job: its whole visit history.
function trapCounts(history, today, todayAppointmentIds) {
  const live = history.filter((a) => !NOT_HAPPENING.has(a.statusId));
  const completed = live.filter((a) => DONE.has(a.statusId) && a.appointmentDate < today).length;
  const future = live.filter((a) => a.statusId === OPEN && a.appointmentDate > today).sort((a, b) => a.appointmentDate.localeCompare(b.appointmentDate));
  const unclosed = live.filter((a) => a.statusId === OPEN && a.appointmentDate < today).map((a) => ({ appointmentId: String(a.appointmentId), date: a.appointmentDate, technicianId: techOf(a) || null }));
  const inHistory = todayAppointmentIds.some((id) => history.some((a) => String(a.appointmentId) === String(id)));
  return {
    verified: inHistory,
    completed,
    remaining: future.length,
    day: completed + 1,
    of: completed + 1 + future.length,
    nextVisit: future[0]?.appointmentDate || null,
    nextVisitTechnicianId: future[0] ? techOf(future[0]) || null : null,
    lastDay: future.length === 0,
    setupDay: completed === 0,
    unclosed,
  };
}

// Plans that block findings at this stop: active/pending plans (Catchy Club
// = all three) and the plans of today's visits there.
function blockedPlans(services, stopAppointments, config) {
  const blocked = new Set();
  for (const sv of services || []) {
    if (!PLAN_STATUSES.has(sv.statusId)) continue;
    const c = s(sv.serviceCategoryId);
    if (config.catchyClubCategories.includes(c)) Object.keys(config.plans).forEach((k) => blocked.add(k));
    const p = pricing.planOfCategory(c, config);
    if (p) blocked.add(p);
  }
  for (const a of stopAppointments) {
    const p = pricing.planOfCategory(cat(a), config);
    if (p) blocked.add(p);
  }
  return blocked;
}

// Plans with an open inspection findings quote for this customer (90 days),
// and upsells sent to the office within their repeat window (180 days).
function openFromSheet(rows, customerId, today, config) {
  const out = new Map(); // plan -> { quoted, until }
  for (const r of rows) {
    if (String(r['Customer ID']) !== String(customerId)) continue;
    const plan = String(r['Post ID'] || '').split(':')[1] || '';
    if (!plan || plan === 'none') continue;
    const visit = sheet.toYmd(r['Visit date']);
    if (r.Status === 'quoted') {
      const until = sheet.toYmd(r['Credit good through']);
      if (until && until >= today) out.set(plan, { quoted: visit, until });
    } else if (r.Status === 'task for office' && config.upsells?.[plan]?.repeatDays && visit) {
      const until = cal.addDays(visit, config.upsells[plan].repeatDays);
      if (until > today) out.set(plan, { quoted: visit, until });
    }
  }
  return out;
}

// The findings a tech can still post at a stop, with the bonus.
function findingsFor({ services, stopAppointments, sheetRows, customerId, today, config }) {
  const blocked = blockedPlans(services, stopAppointments, config);
  const open = openFromSheet(sheetRows, customerId, today, config);
  const list = config.findings
    .filter((f) => f.techList)
    .filter((f) => !(config.plans[f.plan] && blocked.has(f.plan)) && !open.has(f.plan))
    .map((f) => ({ key: f.key, short: f.short || f.sheetLabel, plan: f.plan, bonus: f.bonus }));
  return { list, blocked: [...blocked], open: Object.fromEntries(open) };
}

// Group a tech's appointments into stops (customer + address), in route
// order: earliest scheduledTime, then arrival window, then appointment ID.
function stopsOf(appointments) {
  const byKey = new Map();
  for (const a of appointments) {
    const key = `${a.customerId}|${normAddr(a.serviceAddress)}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(a);
  }
  const sortKey = (a) => s(a.scheduledTime) || s(a.arrivalFrom) || '99:99:99';
  const stops = [...byKey.values()].map((appts) => {
    appts.sort((x, y) => sortKey(x).localeCompare(sortKey(y)) || Number(x.appointmentId) - Number(y.appointmentId));
    return { appts, first: appts[0] };
  });
  stops.sort((x, y) => sortKey(x.first).localeCompare(sortKey(y.first)) || Number(x.first.appointmentId) - Number(y.first.appointmentId));
  return stops;
}

const LAST_DAY = '⚠️ LAST DAY: remove ALL traps + note removal status & whether more trapping is recommended';

// The rep's quote app link, and the one that opens a customer in it.
function quoteLinkFor(links, employeeId, config = RQ_CONFIG) {
  const rep = config.reps.find((r) => r.employeeId === employeeId);
  const key = rep && links ? links[rep.id] : null;
  return key ? `${config.pageUrl}?k=${key}` : null;
}
const isQuoteVisit = (a) => s(a.appointmentTypeId) === INSPECTION_QUOTE_TYPE;
const isRemediationDay = (a) => cat(a) === REMEDIATION && s(a.appointmentTypeId) === RQ_CONFIG.briostack.initialTypeId;

// The newest sold quote record for a customer (prefer the one for the
// appointment's service).
function soldRecordFor(records, serviceId) {
  const sold = records.filter((r) => r.status === 'sold' && r.sold);
  return sold.find((r) => String(r.briostack?.serviceId || r.serviceId || '') === String(serviceId)) || sold[sold.length - 1] || null;
}

// A remediation crew day's work order as DM text, split under MAX_CHARS
// at line breaks.
function workOrderTexts(record, customer) {
  const body = rqScope.workOrder(record, record.sold.option, record.sold.plan, { soldDate: record.sold.date, soldBy: record.sold.by, start: record.sold.start, pupSeason: RQ_CONFIG.pricing.bat?.pupSeason });
  const head = `🧰 Crew work order: ${customer} (${record.customer.address || ''})`;
  const texts = [];
  let cur = head;
  for (const line of body.split('\n')) {
    if (`${cur}\n${line}`.length > MAX_CHARS) {
      texts.push(cur);
      cur = `🧰 Work order, continued: ${customer}`;
    }
    cur = `${cur}\n${line}`;
  }
  texts.push(cur);
  return texts;
}

// Quotes the rep sent that are due a follow-up today (Daniel, Dec 16: call
// on site if there's time, then a reminder a few days later). Not sold yet,
// and today is one of the record's follow-up days after the send day.
function followUpsDue(records, today) {
  return records.filter((r) => r.status === 'sent' && !r.sold && (r.calls || []).slice(1).includes(today))
    .sort((a, b) => String(a.sentDate).localeCompare(String(b.sentDate)));
}

function followUpText(records, link) {
  const fmtPhone = (p) => (/^\+1\d{10}$/.test(p || '') ? `(${p.slice(2, 5)}) ${p.slice(5, 8)}-${p.slice(8)}` : p || '');
  const lines = [`📞 Quotes to follow up on today (${records.length}): call, answer their questions and get it confirmed.`];
  for (const r of records) {
    const c = r.customer || {};
    const o = r.options || {};
    const phone = fmtPhone((c.phones || [])[0]);
    const open = link ? ` · [Open it](${link}&c=${c.customerId})` : '';
    lines.push(`• *${c.name}* (#${c.customerId})${phone ? ` ${phone}` : ''}: Complete ${money(o.complete?.total || 0)} · Essential ${money(o.essential?.total || 0)}, sent ${shortDay(r.sentDate)}${open}`);
  }
  lines.push('When they say yes, tap "Customer said yes" in the app. The office confirms the day and takes payment.');
  return lines.join('\n');
}

function stopLines(stop, n, ctx, tech = {}) {
  const { first, appts } = stop;
  const lines = [`**${n}. ${customerName(first)}**`];
  if (s(first.serviceAddress?.address)) lines.push(`📍 [${streetCity(first.serviceAddress)}](${mapsUrl(first.serviceAddress)})`);
  const services = [...new Set(appts.map(shortCategory))];
  const extras = [];
  if (appts.some(isInitial)) extras.push('🆕 Initial');
  const win = appts.find((a) => s(a.arrivalFrom) && s(a.arrivalThru));
  if (win) extras.push(`⏰ ${clock(win.arrivalFrom)} – ${clock(win.arrivalThru)}`);
  lines.push([services.join(' + '), ...extras].join(' · '));
  for (const sid of [...new Set(appts.filter((a) => cat(a) === TRAPPING).map((a) => String(a.serviceId)))]) {
    const job = ctx.trapJobs.find((j) => j.serviceId === sid && j.customerId === String(first.customerId));
    if (!job || job.error || !job.verified) lines.push('🪤 Trap check (couldn\'t get the day count, check Briostack)');
    else lines.push(job.lastDay ? `🪤 Day ${job.day} of ${job.of} — ${LAST_DAY}` : `🪤 Day ${job.day} of ${job.of}${job.setupDay ? ' (setup day)' : ''}`);
  }
  const link = ctx.quoteLinks?.get(tech.id);
  if (link && appts.some(isQuoteVisit)) lines.push(`📝 [Quote this home in the app](${link}&c=${first.customerId})`);
  const job = ctx.workOrders?.get(stop);
  if (job) lines.push(job.error ? '🧰 Remediation job: work order on the Documents tab in Briostack (couldn\'t load it here)' : '🧰 Remediation job: the full crew work order is below');
  const f = ctx.findingsByStop.get(stop);
  if (f?.error) lines.push('🔍 Inspection findings: couldn\'t check this customer\'s plans today');
  else if (f && f.list.length) lines.push(`🔍 ${f.list.map((x) => `${x.short} ${money(x.bonus)}`).join(' · ')}`);
  else lines.push('🔍 No inspection findings at this stop');
  return lines.join('\n');
}

// One tech's DM, split into messages under MAX_CHARS at stop boundaries.
function techTexts(tech, stops, ctx) {
  const date = longDay(ctx.today);
  if (!stops.length) return [`👷 Good morning, ${tech.first}! No appointments on your schedule today (${date}).`];
  const appts = stops.flatMap((x) => x.appts);
  const counts = new Map();
  for (const a of appts) counts.set(shortCategory(a), (counts.get(shortCategory(a)) || 0) + 1);
  const byCat = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, v]) => `${k} ${v}`).join(' · ');
  const head = [
    `🌅 Good morning, ${tech.first}! Your route for ${date}: ${stops.length} stop${stops.length === 1 ? '' : 's'}, ${appts.length} appointment${appts.length === 1 ? '' : 's'}`,
    byCat,
    '🔍 = inspection findings you can post at that stop, with your bonus',
    ...(ctx.minimum?.get(tech.id) ? [ctx.minimum.get(tech.id)] : []),
  ].join('\n');
  const foot = '🔄 Please refresh Briostack before you leave the office each morning as we make final tweaks for your day.';
  const blocks = stops.map((st, i) => stopLines(st, i + 1, ctx, tech));
  const texts = [];
  let cur = head;
  for (const b of blocks) {
    if (`${cur}\n\n${b}`.length > MAX_CHARS) {
      texts.push(cur);
      cur = `(${tech.first}'s route, continued)\n\n${b}`;
    } else cur = `${cur}\n\n${b}`;
  }
  if (`${cur}\n\n${foot}`.length > MAX_CHARS) {
    texts.push(cur);
    cur = foot;
  } else cur = `${cur}\n\n${foot}`;
  texts.push(cur);
  for (const st of stops) {
    const job = ctx.workOrders?.get(st);
    if (job && !job.error) texts.push(...job.texts);
  }
  return texts;
}

async function listAll(fetchPage) {
  const out = [];
  for (let start = 0; start < 2000; start += 100) {
    const page = await fetchPage(start);
    if (!Array.isArray(page)) throw new Error(`Briostack returned ${JSON.stringify(page).slice(0, 160)}`);
    out.push(...page);
    if (page.length < 100) break;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['out', 'date'], flags: ['no-sheet'] });
  if (!args.out) throw new Error('usage: tech-route.js --out DIR [--date YYYY-MM-DD] [--no-sheet]');
  const config = loadConfig();
  const today = args.date || cal.toEastern(Date.now()).date;
  const errors = [];
  const q = (filter, start) => `limit=100&start=${start}&sort-by=appointmentId&filter=${encodeURIComponent(filter)}`;
  // Plain GETs with sort-by paging (the shared client's helpers don't sort,
  // and paging without a sort isn't stable). Same retry on rate limits.
  const B = (process.env.BRIOSTACK_BASE_URL || 'https://catchypestsolutions.briostack.io/rest/v1/').replace(/\/?$/, '/');
  async function raw(p) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetch(`${B}${p}`, { headers: { 'X-Api-Key': requireEnv(['BRIOSTACK_API_KEY']).BRIOSTACK_API_KEY } });
      const text = await res.text();
      await new Promise((r) => setTimeout(r, 400));
      if (text.includes('Too Many Requests')) {
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        continue;
      }
      if (!res.ok) throw new Error(`Briostack GET ${p.split('?')[0]} -> ${res.status} ${text.slice(0, 120)}`);
      return JSON.parse(text);
    }
    throw new Error(`Briostack GET ${p.split('?')[0]} kept returning Too Many Requests`);
  }

  const appointments = await listAll((start) => raw(`appointments?${q(`appointmentDate="${today}"`, start)}`));
  if (!appointments.length) throw new Error(`no appointments returned for ${today}`);
  const live = appointments.filter((a) => !NOT_HAPPENING.has(a.statusId));
  const techIds = new Set(TECHS.map((t) => t.id));
  const routeAppts = live.filter((a) => techIds.has(techOf(a)) && a.statusId === OPEN && !isPlaceHolder(a));

  // Trapping jobs today (any tech, Daniel or unassigned): Step 4.
  const trapToday = live.filter((a) => cat(a) === TRAPPING);
  const trapJobs = [];
  for (const [key, appts] of groupBy(trapToday, (a) => `${a.customerId}|${a.serviceId}`)) {
    const [customerId, serviceId] = key.split('|');
    const a = appts[0];
    const job = {
      customerId, serviceId, customer: customerName(a), address: streetCity(a.serviceAddress),
      appointmentIds: appts.map((x) => String(x.appointmentId)), technicianId: techOf(a) || null,
      technician: TECHS.find((t) => t.id === techOf(a))?.name || [s(a.primaryTechnicianFirstName), s(a.primaryTechnicianLastName)].filter(Boolean).join(' ') || null,
    };
    if (appts.length > 1) job.duplicateToday = true;
    try {
      const history = await listAll((start) => raw(`customers/${customerId}/appointments?${q(`serviceId="${serviceId}"`, start)}`));
      Object.assign(job, trapCounts(history, today, job.appointmentIds));
    } catch (err) {
      job.error = err.message;
      errors.push(`trap history ${job.customer}: ${err.message}`);
    }
    trapJobs.push(job);
  }

  // Services for every customer on a route and every trapping customer.
  const services = {};
  for (const cid of [...new Set([...routeAppts, ...trapToday].map((a) => String(a.customerId)))]) {
    try {
      const list = await raw(`customers/${cid}/services`);
      if (!Array.isArray(list)) throw new Error(JSON.stringify(list).slice(0, 120));
      services[cid] = list.map((x) => ({ serviceId: String(x.serviceId), statusId: x.statusId, serviceCategoryId: s(x.serviceCategoryId), serviceCategoryName: s(x.serviceCategoryName), nextAppointmentDate: x.nextAppointmentDate || null, primarySalesRepId: x.primarySalesRepId ? String(x.primarySalesRepId) : null, primarySalesRepName: x.primarySalesRepName || null }));
    } catch (err) {
      services[cid] = null;
      errors.push(`services for customer ${cid}: ${err.message}`);
    }
  }

  let sheetRows = [];
  if (!args['no-sheet']) {
    try {
      sheetRows = (await sheet.readSheet(config.testMode !== false ? config.sheet.testId : config.sheet.liveId)).items;
    } catch (err) {
      errors.push(`Inspection Findings Leads sheet: ${err.message} (open quotes not checked)`);
    }
  }

  // Weekly minimum: counted findings so far this pay week and days worked
  // before today (completed appointments), plus today for techs on the road.
  const minimum = new Map();
  const week = M.weekOf(today);
  if (M.applies(week, config) && !args['no-sheet']) {
    try {
      const before = week.start < today ? await listAll((start) => raw(`appointments?${q(`appointmentDate>="${week.start}" and appointmentDate<="${cal.addDays(today, -1)}"`, start)}`)) : [];
      const ifTechs = Object.values(config.technicians);
      const worked = M.daysWorked(before, ifTechs);
      const counts = M.countedFindings(sheetRows, week.start, today);
      for (const tech of TECHS) {
        const t = ifTechs.find((x) => x.employeeId === tech.id);
        const onRoute = routeAppts.some((a) => techOf(a) === tech.id);
        if (!t || !onRoute) continue;
        minimum.set(tech.id, M.routeLine({ counted: counts[t.fullName] || 0, daysSoFar: (worked[t.employeeId] || 0) + 1, week }, config));
      }
    } catch (err) {
      errors.push(`weekly findings minimum: ${err.message} (left off the route DMs)`);
    }
  }

  // Remediation: the reps' quote app links and today's crew work orders
  // (Drive, the remediation quote app's folder).
  const quoteLinks = new Map();
  const workOrders = new Map();
  const followUps = new Map();
  const reps = TECHS.filter((t) => RQ_CONFIG.reps.some((r) => r.employeeId === t.id));
  if (reps.length) {
    try {
      const folder = (await rqDrive.find(`name='${RQ_CONFIG.driveFolder}' and mimeType='application/vnd.google-apps.folder' and trashed=false`, 'id', 2))[0];
      const file = folder ? (await rqDrive.find(`name='rep-links.json' and '${folder.id}' in parents and trashed=false`, 'id', 2))[0] : null;
      const links = file ? await rqDrive.readJson(file.id) : null;
      if (!links) errors.push('quote app links: rep-links.json not in Drive yet (run authorize in the relay); left off the route DMs');
      for (const t of reps) {
        const url = quoteLinkFor(links, t.id);
        if (url) quoteLinks.set(t.id, url);
      }
    } catch (err) {
      errors.push(`quote app links: ${err.message} (left off the route DMs)`);
    }
    for (const t of reps) {
      const rep = RQ_CONFIG.reps.find((r) => r.employeeId === t.id);
      try {
        const records = [];
        for (const f of await rqDrive.findRecords({ rep: rep.id, status: 'sent' })) records.push(await rqDrive.readJson(f.id));
        const due = followUpsDue(records, today);
        if (due.length) followUps.set(t.id, followUpText(due, quoteLinks.get(t.id)));
      } catch (err) {
        errors.push(`quote follow-ups for ${t.first}: ${err.message} (left off the route DM)`);
      }
    }
  }
  const ctx = { today, trapJobs, findingsByStop: new Map(), minimum, quoteLinks, workOrders };
  const messages = [];
  for (const tech of TECHS) {
    const stops = stopsOf(routeAppts.filter((a) => techOf(a) === tech.id));
    for (const st of stops) {
      const cid = String(st.first.customerId);
      const day = st.appts.find(isRemediationDay);
      if (day) {
        try {
          const files = await rqDrive.findRecords({ customerId: cid, status: 'sold' });
          const records = [];
          for (const f of files) records.push(await rqDrive.readJson(f.id));
          const record = soldRecordFor(records.reverse(), day.serviceId);
          if (!record) throw new Error('no sold quote in Drive');
          workOrders.set(st, { quoteId: record.quoteId, texts: workOrderTexts(record, customerName(st.first)) });
        } catch (err) {
          workOrders.set(st, { error: err.message });
          errors.push(`remediation work order for ${customerName(st.first)}: ${err.message}`);
        }
      }
      ctx.findingsByStop.set(st, services[cid] === null ? { error: true } : findingsFor({ services: services[cid], stopAppointments: st.appts, sheetRows, customerId: cid, today, config }));
    }
    messages.push({
      tech: tech.name,
      slackUser: tech.slack,
      channel: tech.slack,
      appointments: stops.reduce((n, st) => n + st.appts.length, 0),
      stops: stops.map((st) => ({ customerId: String(st.first.customerId), customer: customerName(st.first), address: streetCity(st.first.serviceAddress), appointmentIds: st.appts.map((a) => String(a.appointmentId)), findings: ctx.findingsByStop.get(st), workOrder: workOrders.get(st)?.quoteId || null })),
      texts: [...techTexts(tech, stops, ctx), ...(followUps.has(tech.id) ? [followUps.get(tech.id)] : [])],
    });
  }

  fs.mkdirSync(args.out, { recursive: true });
  const file = path.join(path.resolve(args.out), 'tech-route.json');
  fs.writeFileSync(file, JSON.stringify({ date: today, findingsVersion: config.findingsVersion?.version || null, appointments: appointments.length, messages, trapJobs, services, errors }, null, 2));
  process.stdout.write(`${JSON.stringify({ date: today, appointments: appointments.length, techs: messages.length, stops: messages.reduce((n, m) => n + m.stops.length, 0), trapJobs: trapJobs.length, path: file, errors })}\n`);
}

function groupBy(items, keyFn) {
  const m = new Map();
  for (const it of items) {
    const k = keyFn(it);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(it);
  }
  return m;
}

if (require.main === module) {
  main().catch((err) => {
    process.stdout.write(`${JSON.stringify({ error: err.message })}\n`);
    process.exit(1);
  });
}

module.exports = { TECHS, trapCounts, blockedPlans, openFromSheet, findingsFor, stopsOf, techTexts, clock, shortDay, quoteLinkFor, soldRecordFor, workOrderTexts, followUpsDue, followUpText };
