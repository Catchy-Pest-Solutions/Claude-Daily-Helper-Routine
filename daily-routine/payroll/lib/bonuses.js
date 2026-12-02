// Pure math for the two weekly tech bonuses that ride along with the
// commission payroll (Daniel, Dec 1, 2026). No API calls, so it can be
// tested; payroll/bonuses.js does the reading.
//
// - Inspection findings: each tech's counted bonuses on the Leads sheet.
// - Google review pool: $10 × net new Google reviews across all of the
//   company's Business Profiles, split among the techs by clock hours.
const cal = require('../../src/callReview/calendar');

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const toNumber = (v) => Number(String(v ?? '').replace(/[$,\s]/g, '')) || 0;
const toYmd = (v) => {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : s;
};

// The Leads sheet's pay week runs a day behind payroll (Thursday-Wednesday
// by visit date: the inspection routine runs the next morning), so its
// window is the pay period shifted back one day.
function inspectionWindow(period) {
  return { from: cal.addDays(period.from, -1), thru: cal.addDays(period.thru, -1) };
}

// rows: Leads sheet rows ({Tech, 'Visit date', Bonus, Counted, Customer,
// Finding, Plan}). sheetTechs: inspection-findings config.technicians (the
// sheet's Tech name -> Briostack employeeId). Returns {byTech: {payrollTechId:
// {total, counted, notCounted}}, total, window, flags}.
function inspectionBonuses(rows, sheetTechs, config, period) {
  const window = inspectionWindow(period);
  const idByName = {};
  for (const t of Object.values(sheetTechs)) idByName[t.fullName] = t.employeeId;
  const payrollIds = new Set(config.techs.map((t) => t.id));
  const byTech = Object.fromEntries(config.techs.map((t) => [t.id, { total: 0, counted: 0, notCounted: 0 }]));
  const flags = [];
  const unknown = {};
  const uncounted = [];
  for (const r of rows) {
    const d = toYmd(r['Visit date']);
    if (!d || d < window.from || d > window.thru) continue;
    const id = idByName[r.Tech];
    if (!payrollIds.has(id)) {
      if (toNumber(r.Bonus)) unknown[r.Tech || '(blank)'] = (unknown[r.Tech || '(blank)'] || 0) + toNumber(r.Bonus);
      continue;
    }
    // Every bonus on the sheet is paid, Counted yes or no (Daniel, Dec 1,
    // 2026): a "no" row with a bonus is paid, as in the sheet's week total.
    byTech[id].total += toNumber(r.Bonus);
    if (r.Counted === 'yes') byTech[id].counted++;
    else {
      byTech[id].notCounted++;
      if (toNumber(r.Bonus) > 0) uncounted.push(`${r.Tech} ${d} ${r.Customer} $${toNumber(r.Bonus)}`);
    }
  }
  if (uncounted.length) flags.push(`Inspection findings: paid ${uncounted.length} row(s) marked Counted = no that carry a bonus (Daniel: pay them): ${uncounted.join('; ')}.`);
  for (const t of Object.values(byTech)) t.total = round2(t.total);
  for (const [name, amt] of Object.entries(unknown)) flags.push(`Inspection findings: "${name}" has $${amt} of counted bonuses on the Leads sheet but isn't a payroll tech. Not paid; check the sheet.`);
  return { byTech, total: round2(Object.values(byTech).reduce((s, t) => s + t.total, 0)), window, flags };
}

// history: rows from the Google Reviews sheet [{'Week ending', Profile,
// Reviews}], one row per profile per pay period. counts: [{name, reviews}]
// read this week. The pool is $perReview × (this week's total − the highest
// total of any earlier week), never below $0 (Daniel, Dec 1, 2026: removed
// reviews don't come back, so only a new high pays). A profile missing from
// this week or the latest earlier week makes the totals not compare, so
// it's flagged and the pool is held.
function reviewPool(history, counts, config, period) {
  const g = config.googleReviews;
  const flags = [];
  const total = counts.reduce((s, c) => s + c.reviews, 0);
  const earlier = history.filter((r) => toYmd(r['Week ending']) < period.thru);
  const lastWeek = earlier.map((r) => toYmd(r['Week ending'])).sort().at(-1) || null;
  const out = { total, counts, lastWeek, lastTotal: null, newReviews: 0, pool: 0, held: false, flags };
  if (g.startsFrom && period.from < g.startsFrom) {
    out.held = true;
    flags.push(`Google review pool starts with the pay period beginning ${g.startsFrom}; this week's counts are recorded as the starting point only.`);
    return out;
  }
  if (!lastWeek) {
    out.held = true;
    flags.push('Google review pool: first week, no earlier count to compare with. This week\'s counts are the starting point; the pool starts next week.');
    return out;
  }
  const prev = earlier.filter((r) => toYmd(r['Week ending']) === lastWeek);
  const prevBy = Object.fromEntries(prev.map((r) => [r.Profile, toNumber(r.Reviews)]));
  const nowNames = counts.map((c) => c.name);
  const missing = [...nowNames.filter((n) => !(n in prevBy)), ...Object.keys(prevBy).filter((n) => !nowNames.includes(n))];
  const weekTotals = {};
  for (const r of earlier) weekTotals[toYmd(r['Week ending'])] = (weekTotals[toYmd(r['Week ending'])] || 0) + toNumber(r.Reviews);
  out.lastTotal = Object.values(prevBy).reduce((s, n) => s + n, 0);
  out.highTotal = Math.max(...Object.values(weekTotals));
  out.highWeek = Object.keys(weekTotals).filter((w) => weekTotals[w] === out.highTotal).sort().at(-1);
  if (missing.length) {
    out.held = true;
    flags.push(`Google review pool held: ${missing.join(', ')} isn't in both this week's and last week's counts, so the totals don't compare. Ask Daniel.`);
    return out;
  }
  out.byProfile = counts.map((c) => ({ name: c.name, reviews: c.reviews, change: c.reviews - prevBy[c.name] }));
  const diff = total - out.highTotal;
  out.newReviews = Math.max(0, diff);
  out.pool = round2(out.newReviews * g.perReview);
  if (total < out.lastTotal) flags.push(`Google reviews went DOWN by ${out.lastTotal - total} since ${lastWeek} (Google removed more than came in).`);
  if (diff <= 0) flags.push(`Google reviews: ${total} is not above the highest total so far (${out.highTotal}, week ending ${out.highWeek}): review pool is $0 this week.`);
  for (const p of out.byProfile) if (p.change < 0) flags.push(`Google review count fell on ${p.name}: ${p.reviews + -p.change} → ${p.reviews}.`);
  return out;
}

// Picks the Places search result that is this profile: same ZIP code and
// same street number as the address in config.json (several Catchy
// profiles share a name, so the name alone can't tell them apart).
// results: [{id, displayName: {text}, formattedAddress, userRatingCount}].
// Returns the one match, or throws when there's none or more than one.
function matchPlace(results, profile) {
  const zip = (profile.address.match(/\b(\d{5})\b(?!.*\b\d{5}\b)/) || [])[1];
  const num = (profile.address.match(/^\s*(\d+)/) || [])[1];
  const hits = (results || []).filter((r) => {
    const a = String(r.formattedAddress || '');
    return zip && num && new RegExp(`\\b${zip}\\b`).test(a) && new RegExp(`^\\s*${num}\\b`).test(a) && /catchy/i.test(r.displayName?.text || '');
  });
  if (hits.length !== 1) throw new Error(`Google profile "${profile.name}" (${profile.address}): ${hits.length ? `${hits.length} matches` : 'no match'} in the Places search (${(results || []).map((r) => `${r.displayName?.text} | ${r.formattedAddress}`).join('; ') || 'no results'})`);
  return hits[0];
}

// Split an amount among the techs by clock minutes, like the commission.
function splitByMinutes(amount, minutes) {
  const total = Object.values(minutes).reduce((s, m) => s + m, 0);
  return Object.fromEntries(Object.entries(minutes).map(([id, m]) => [id, total ? round2((amount * m) / total) : 0]));
}

module.exports = { inspectionWindow, inspectionBonuses, reviewPool, matchPlace, splitByMinutes, toYmd, toNumber };
