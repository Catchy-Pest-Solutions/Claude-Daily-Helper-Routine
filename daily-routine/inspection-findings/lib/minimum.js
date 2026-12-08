// The weekly findings minimum (Daniel, Dec 8, 2026; config.weeklyMinimum):
// each tech must average perDay (3) counted findings per day worked over the
// pay week, Thursday-Wednesday by visit date (15 for a 5-day week). Only
// findings that pass the routine's checks and earn a bonus count: one per
// finding on a Leads sheet row with a bonus (a quote request is one). Days
// worked: days the tech was primary on a completed Briostack appointment.
// Miss it: no findings bonus that week (payroll pays $0) and a write-up.
//
// Used by payroll.js (the Thursday summary and the techs' DMs),
// payroll/bonuses.js (pays $0) and daily-summary/tech-route.js (the route
// DM's count).
const cal = require('../../src/callReview/calendar');
const sheet = require('./sheet');

// The pay week (Thursday-Wednesday) a date falls in.
function weekOf(ymd) {
  let start = ymd;
  while (cal.weekdayOf(start) !== 4) start = cal.addDays(start, -1);
  return { start, end: cal.addDays(start, 6) };
}

// Findings on one Leads sheet row ("Carpenter bees; Hornet nest" = 2).
function findingsOnRow(r) {
  return String(r.Finding || '').split(';').map((x) => x.trim()).filter(Boolean).length || 1;
}

// Counted findings per sheet Tech name between from and thru (visit dates).
function countedFindings(rows, from, thru) {
  const out = {};
  for (const r of rows) {
    const d = sheet.toYmd(r['Visit date']);
    if (!d || d < from || d > thru || !(sheet.toNumber(r.Bonus) > 0)) continue;
    out[r.Tech] = (out[r.Tech] || 0) + findingsOnRow(r);
  }
  return out;
}

// Days each tech worked: distinct dates with a completed appointment where
// they're the primary technician (their other Briostack IDs too).
// appointments: Briostack appointment records. techs: config.technicians
// values. Returns { employeeId: days }.
function daysWorked(appointments, techs) {
  const dates = {};
  for (const a of appointments) {
    if (a.statusId !== 'SVC_TICK_COMPLETED' || !a.primaryTechnicianId) continue;
    const id = String(a.primaryTechnicianId);
    const t = techs.find((x) => [x.employeeId, ...(x.otherEmployeeIds || [])].includes(id));
    if (!t) continue;
    (dates[t.employeeId] ||= new Set()).add(a.appointmentDate);
  }
  return Object.fromEntries(Object.entries(dates).map(([k, v]) => [k, v.size]));
}

// Every appointment between two dates (pages of 100).
async function appointmentsBetween(brio, from, thru) {
  const all = [];
  for (let start = 0; start < 5000; start += 100) {
    const page = await brio.listAppointmentsBetween(from, thru, start);
    all.push(...page);
    if (page.length < 100) break;
  }
  return all;
}

const applies = (week, config) => Boolean(config.weeklyMinimum && week.start >= config.weeklyMinimum.since);

// One tech's standing for a finished week.
function standing({ counted = 0, days = 0 }, config) {
  const required = days * config.weeklyMinimum.perDay;
  return { counted, days, required, met: counted >= required, short: Math.max(0, required - counted) };
}

// Every tech's standing for a finished pay week. rows: the Leads sheet.
// worked: daysWorked() for that week.
function evaluate({ rows, techs, week, worked, config }) {
  const counts = countedFindings(rows, week.start, week.end);
  return techs.map((t) => ({ tech: t.fullName, name: t.name, employeeId: t.employeeId, ...standing({ counted: counts[t.fullName] || 0, days: worked[t.employeeId] || 0 }, config) }));
}

const shortDay = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });

// The DM a tech gets on Thursday when they missed the minimum. Sent from
// Daniel's account; tags him so he can follow up with the write-up.
function missedMessage(s, week, { slackUser, danielSlackUserId, wouldHaveBeen }) {
  return [
    `Hi ${s.name}, your inspection findings for the week of ${shortDay(week.start)} - ${shortDay(week.end)}: *${s.counted} counted* over ${s.days} day${s.days === 1 ? '' : 's'} worked. The minimum is 3 a day, so *${s.required}* for your week (${s.short} short).`,
    `That means no findings bonus this week${wouldHaveBeen ? ` (it would have been $${wouldHaveBeen})` : ''}, and a write-up. <@${danielSlackUserId}> will follow up with you.`,
    'Remember: every stop is a chance. Check the 🔍 list on your route DM each morning, and post two photos plus what and where for every finding.',
  ].join('\n\n');
}

// The route DM line: where the tech stands this week so far. counted:
// findings already on the sheet this week (yesterday's posts count after
// the 9 AM review). daysSoFar: days worked this week before today, plus
// today when they have stops.
function routeLine({ counted, daysSoFar, week }, config) {
  const need = daysSoFar * config.weeklyMinimum.perDay;
  const left = Math.max(0, need - counted);
  const head = `📊 Findings this week (since Thu ${shortDay(week.start)}): ${counted} counted`;
  if (!left) return `${head}. You're on track: ${need} needed through today (3 a day). Keep it up!`;
  return `${head}. You need ${need} through today (3 a day × ${daysSoFar} day${daysSoFar === 1 ? '' : 's'}): *${left} more*. Miss the weekly minimum and there's no findings bonus that week.`;
}

module.exports = { weekOf, findingsOnRow, countedFindings, daysWorked, appointmentsBetween, applies, standing, evaluate, missedMessage, routeLine };
