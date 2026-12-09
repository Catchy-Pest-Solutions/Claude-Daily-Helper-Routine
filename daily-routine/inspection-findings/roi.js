#!/usr/bin/env node
// Inspection findings ROI (Daniel, Dec 8): what the quotes and office tasks
// turned into, against the bonuses paid to the techs.
//
//   node inspection-findings/roi.js --out DIR [--today YYYY-MM-DD]
//
// Reads the Leads sheet (every row since go-live) and, for each customer
// and plan the routine quoted or sent to the office, looks in Briostack for
// a service in that plan's categories created on or after the tech's visit
// (not cancelled). That service is the upsell:
//   completed  an appointment on it is serviced
//   scheduled  sold, first visit not done yet
// Revenue is the service's initial amount (first-year contract value shown
// too). Bonuses are the sheet's Bonus column (all rows, counted or not, so
// Daniel's hand edits count). Writes DIR/roi.json and DIR/roi.md (the Slack
// message) and prints a one-line summary.
//
// Attribution is "sold after we flagged it": a customer who would have
// bought anyway still counts. Bat sales are matched by category name.
// Remediation & Specialty Services (12509, config.remediation; Dec 8):
// encapsulation findings and droppings quotes (since the remediation
// visits started) are leads for a 12509 job; the routine's own $0
// "Inspection & Quote" service doesn't count, only a 12509 service with a
// price (the sold encapsulation, exclusion or insulation job).

const fs = require('fs');
const path = require('path');
const { parseArgs } = require('../lead-followup/lib/env');
const sheet = require('./lib/sheet');
const cal = require('../src/callReview/calendar');
const { createBriostack } = require('../lead-followup/lib/briostack');

const DEAD = new Set(['CSC_SCRATCH', 'CSC_CANCELLED', 'CSC_CANCELED']);
const TRACKED_STATUSES = new Set(['quoted', 'task for office', 'quote request']);
const NAME_MATCH = { bat: /bat/i, encapsulation: /encapsul|crawl\s*space|vapor/i };
const PLAN_LABEL = { signature: 'Signature', critter: 'Critter Control', termite: 'TermiteShield', bat: 'Bat Remediation', encapsulation: 'Encapsulation (remediation)', exclusion: 'Exclusion (remediation)' };

const money = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const ymd = (iso) => String(iso || '').slice(0, 10);

const priced = (s) => (Number(s.initialAmount) || 0) > 0 || (Number(s.regularAmount) || 0) > 0 || (Number(s.serviceContract?.contractValue) || 0) > 0;

function planMatcher(planKey, config) {
  const rem = config.remediation?.categoryId;
  if (rem && ['encapsulation', 'exclusion'].includes(planKey)) {
    return (s) => priced(s) && (String(s.serviceCategoryId || '').trim() === rem || (planKey === 'encapsulation' && NAME_MATCH.encapsulation.test(String(s.serviceCategoryName || ''))));
  }
  const cats = config.plans?.[planKey]?.categories;
  if (cats) return (s) => cats.includes(String(s.serviceCategoryId || '').trim());
  if (NAME_MATCH[planKey]) return (s) => NAME_MATCH[planKey].test(String(s.serviceCategoryName || ''));
  return null;
}

// The leads the routine created: one per customer + plan, at its first visit.
// A quoted droppings finding since the remediation visits began is also an
// "exclusion" lead (the whole-home exclusion is quoted at that visit).
function leadsFrom(rows, config = null) {
  const leads = new Map();
  const since = config?.remediation?.since;
  const droppings = new Set((config?.findings || []).filter((f) => f.remediation === 'exclusion').map((f) => f.sheetLabel));
  const add = (r, plan, visit, id) => {
    const key = `${id}:${plan}`;
    const prev = leads.get(key);
    if (!prev) leads.set(key, { customerId: id, customer: r.Customer, plan, visit, tech: r.Tech, status: r.Status, quote: plan === 'exclusion' ? '' : r.Quote });
    else if (visit && (!prev.visit || visit < prev.visit)) Object.assign(prev, { visit, tech: r.Tech, quote: plan === 'exclusion' ? '' : r.Quote || prev.quote });
  };
  for (const r of rows) {
    const plan = String(r['Post ID'] || '').split(':')[1];
    const id = String(r['Customer ID'] || '').trim();
    if (!id || !plan || plan === 'none' || !TRACKED_STATUSES.has(r.Status)) continue;
    const visit = sheet.toYmd(r['Visit date']) || null;
    add(r, plan, visit, id);
    const found = String(r.Finding || '').split(';').map((x) => x.trim());
    if (since && visit && visit >= since && r.Status === 'quoted' && found.some((f) => droppings.has(f))) add(r, 'exclusion', visit, id);
  }
  return [...leads.values()];
}

// Matches one lead to the service sold for it, if any.
function matchSale(lead, services, appointments, config) {
  const isPlan = planMatcher(lead.plan, config);
  if (!isPlan || !lead.visit) return null;
  const sold = services
    .filter((s) => isPlan(s) && !DEAD.has(s.statusId) && ymd(s.createdDate) >= lead.visit)
    .sort((a, b) => ymd(a.createdDate).localeCompare(ymd(b.createdDate)))[0];
  if (!sold) return null;
  const visits = appointments.filter((a) => String(a.serviceId) === String(sold.serviceId));
  const done = visits.filter((a) => a.statusId === 'SVC_TICK_COMPLETED').map((a) => a.appointmentDate).sort();
  const next = visits.filter((a) => a.statusId !== 'SVC_TICK_COMPLETED' && a.active !== false).map((a) => a.appointmentDate).sort();
  const initial = Number(sold.initialAmount) || 0;
  return {
    serviceId: String(sold.serviceId),
    category: String(sold.serviceCategoryName || '').trim(),
    created: ymd(sold.createdDate),
    status: done.length ? 'completed' : 'scheduled',
    firstVisit: done[0] || next[0] || sold.nextAppointmentDate || null,
    initial,
    firstYear: Number(sold.serviceContract?.firstYearValue) || initial,
  };
}

function summarize({ rows, leads, today }) {
  const bonuses = rows.reduce((t, r) => t + sheet.toNumber(r.Bonus), 0);
  const sold = leads.filter((l) => l.sale);
  const sum = (list, f) => list.reduce((t, l) => t + f(l), 0);
  const completed = sold.filter((l) => l.sale.status === 'completed');
  const scheduled = sold.filter((l) => l.sale.status === 'scheduled');
  const revenue = { completed: sum(completed, (l) => l.sale.initial), scheduled: sum(scheduled, (l) => l.sale.initial) };
  revenue.total = revenue.completed + revenue.scheduled;
  const firstYear = sum(sold, (l) => l.sale.firstYear);
  const byPlan = {};
  for (const l of leads) {
    const p = (byPlan[l.plan] ||= { leads: 0, sold: 0, revenue: 0 });
    p.leads += 1;
    if (l.sale) { p.sold += 1; p.revenue += l.sale.initial; }
  }
  const byTech = {};
  for (const r of rows) {
    const t = (byTech[r.Tech || '?'] ||= { bonuses: 0, sold: 0, revenue: 0 });
    t.bonuses += sheet.toNumber(r.Bonus);
  }
  for (const l of sold) {
    const t = (byTech[l.tech || '?'] ||= { bonuses: 0, sold: 0, revenue: 0 });
    t.sold += 1;
    t.revenue += l.sale.initial;
  }
  const roi = (rev) => (bonuses ? (rev - bonuses) / bonuses : null);
  return {
    today,
    since: rows.map((r) => sheet.toYmd(r['Visit date'])).filter(Boolean).sort()[0] || null,
    bonuses,
    leads: leads.length,
    sold: sold.length,
    completed: completed.length,
    scheduled: scheduled.length,
    revenue,
    firstYear,
    roiCompleted: roi(revenue.completed),
    roiTotal: roi(revenue.total),
    roiFirstYear: roi(firstYear),
    byPlan,
    byTech,
  };
}

const pct = (x) => (x === null ? 'n/a' : `${x >= 0 ? '+' : ''}${Math.round(x * 100).toLocaleString('en-US')}%`);

function markdown(s, sold) {
  const positive = s.revenue.total >= s.bonuses;
  const lines = [
    `**Inspection findings ROI, ${s.today}** (findings since ${s.since})`,
    `${positive ? 'Positive' : 'Not positive yet'}: ${money(s.revenue.total)} in upsell sales vs ${money(s.bonuses)} in tech bonuses (ROI ${pct(s.roiTotal)}).`,
    '',
    `- Leads sent (customer + plan): ${s.leads}`,
    `- Sold: ${s.sold} (${s.leads ? Math.round((s.sold / s.leads) * 100) : 0}%): ${s.completed} completed, ${s.scheduled} scheduled`,
    `- Completed revenue: ${money(s.revenue.completed)} (ROI ${pct(s.roiCompleted)})`,
    `- Scheduled revenue: ${money(s.revenue.scheduled)}`,
    `- First-year contract value of everything sold: ${money(s.firstYear)} (ROI ${pct(s.roiFirstYear)})`,
    `- Bonuses paid to techs: ${money(s.bonuses)}`,
    '',
    '**By plan** (leads / sold / initial revenue)',
    ...Object.entries(s.byPlan).sort((a, b) => b[1].revenue - a[1].revenue).map(([k, p]) => `- ${PLAN_LABEL[k] || k}: ${p.leads} / ${p.sold} / ${money(p.revenue)}`),
    '',
    '**By tech** (bonuses / sold / initial revenue)',
    ...Object.entries(s.byTech).sort((a, b) => b[1].revenue - a[1].revenue).map(([k, t]) => `- ${k}: ${money(t.bonuses)} / ${t.sold} / ${money(t.revenue)}`),
  ];
  if (sold.length) {
    lines.push('', '**Sales**');
    for (const l of [...sold].sort((a, b) => a.sale.created.localeCompare(b.sale.created))) {
      lines.push(`- ${l.customer} #${l.customerId}: ${PLAN_LABEL[l.plan] || l.plan} ${money(l.sale.initial)}, ${l.sale.status}${l.sale.firstVisit ? ` (${l.sale.status === 'completed' ? 'first visit' : 'first visit set for'} ${l.sale.firstVisit})` : ''} (${l.tech}, found ${l.visit})`);
    }
  }
  lines.push('', '_Counts a service in the quoted plan created on or after the tech\'s visit, not cancelled. Revenue is the initial amount._');
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['out', 'today'] });
  if (!args.out) throw new Error('usage: roi.js --out DIR [--today YYYY-MM-DD]');
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
  const sheetId = config.testMode === false ? config.sheet.liveId : config.sheet.testId;
  const today = args.today || cal.toEastern(Date.now()).date;
  const { items } = await sheet.readSheet(sheetId);
  const rows = items.filter((r) => r['Post ID']);
  const leads = leadsFrom(rows, config);
  const brio = createBriostack({ pauseMs: 600 });
  const byCustomer = new Map();
  for (const l of leads) byCustomer.set(l.customerId, [...(byCustomer.get(l.customerId) || []), l]);
  const failed = [];
  for (const [id, list] of byCustomer) {
    try {
      const services = await brio.getServices(id);
      const candidates = list.filter((l) => services.some((s) => planMatcher(l.plan, config)?.(s) && ymd(s.createdDate) >= (l.visit || '9999')));
      const appointments = candidates.length ? await brio.getAppointments(id) : [];
      for (const l of list) l.sale = matchSale(l, services, appointments, config);
    } catch (err) {
      failed.push(`${id}: ${err.message}`);
    }
  }
  const summary = summarize({ rows, leads, today });
  const sold = leads.filter((l) => l.sale);
  fs.mkdirSync(args.out, { recursive: true });
  fs.writeFileSync(path.join(args.out, 'roi.json'), JSON.stringify({ summary, sales: sold, failed }, null, 1));
  fs.writeFileSync(path.join(args.out, 'roi.md'), markdown(summary, sold) + (failed.length ? `\n\nCouldn't check ${failed.length} customers in Briostack.` : ''));
  process.stdout.write(`${JSON.stringify({ leads: summary.leads, sold: summary.sold, completed: summary.completed, scheduled: summary.scheduled, revenue: summary.revenue.total, bonuses: summary.bonuses, roi: summary.roiTotal, failed: failed.length, path: path.join(args.out, 'roi.md') })}\n`);
}

if (require.main === module) {
  main().catch((err) => {
    process.stdout.write(`${JSON.stringify({ error: err.message })}\n`);
    process.exit(1);
  });
}

module.exports = { leadsFrom, matchSale, summarize, markdown };
