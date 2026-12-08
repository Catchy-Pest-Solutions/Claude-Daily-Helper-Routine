#!/usr/bin/env node
// Step 1b of the weekly payroll: the two tech bonuses (Daniel, Dec 1, 2026).
//
//   node payroll/bonuses.js --out $S [--no-record]
//
// Needs $S/production.json (collect.js) for the pay period.
// - Inspection findings: reads the Leads sheet (inspection-findings
//   config.json sheet.liveId) through office@'s Drive token and totals each
//   tech's counted bonuses for the sheet's pay week (a day behind payroll).
//   A tech under the weekly minimum (3 counted findings per day worked,
//   days from Briostack; from the week starting Dec 10) gets $0 and a flag.
// - Google review pool: reads each Business Profile's review count
//   (userRatingCount) from the Places API with GOOGLE_PLACES_API_KEY (a
//   profile without a place ID is found by its business name + address;
//   the ID is then kept in the sheet), or from $S/reviews.json when Daniel
//   gave the counts by hand. Compares the total with the highest earlier
//   week in the Google Reviews sheet (config.googleReviews.sheetId) and
//   records this week's counts there (one row per profile, replacing this
//   period's rows on a rerun). --no-record reads without writing.
// Writes $S/bonuses.json, prints one JSON line. Sends nothing. If a part
// can't run (no key, no profiles), it says so in flags and pays $0 for it.
require('../lead-followup/lib/proxy');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('../lead-followup/lib/env');
const google = require('../lead-followup/lib/google');
const leads = require('../inspection-findings/lib/sheet');
const B = require('./lib/bonuses');
const M = require('../inspection-findings/lib/minimum');
const { createBriostack } = require('../lead-followup/lib/briostack');
const cal = require('../src/callReview/calendar');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const ifConfig = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'inspection-findings', 'config.json'), 'utf8'));
const REVIEW_COLUMNS = ['Week ending', 'Profile', 'Reviews', 'Read at', 'Place ID'];

async function exportCsv(fileId) {
  const token = await google.accessToken();
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/export?mimeType=text/csv`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Google sheet ${fileId} export -> ${res.status} ${(await res.text()).slice(0, 120)}`);
  const rows = leads.parseCsv(await res.text());
  if (!rows.length) return [];
  const [header, ...rest] = rows;
  return rest.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

async function writeCsv(fileId, items) {
  const token = await google.accessToken();
  const csv = leads.toCsv([REVIEW_COLUMNS, ...items.map((it) => REVIEW_COLUMNS.map((c) => it[c] ?? ''))]);
  const res = await fetch(`https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/csv' },
    body: csv,
  });
  if (!res.ok) throw new Error(`Google Reviews sheet write -> ${res.status} ${(await res.text()).slice(0, 120)}`);
}

async function reviewCount(placeId, key) {
  const res = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
    headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'displayName,userRatingCount' },
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Places API ${placeId} -> ${res.status} ${j.error?.message || ''}`);
  return Number(j.userRatingCount) || 0;
}

async function searchPlace(profile, key) {
  const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.userRatingCount' },
    body: JSON.stringify({ textQuery: `${profile.business}, ${profile.address}`, pageSize: 10 }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Places search for ${profile.name} -> ${res.status} ${j.error?.message || ''}`);
  return B.matchPlace(j.places, profile);
}

// Each profile's count: by its place ID (config.json, else the last one
// recorded in the Google Reviews sheet), or found by business name + address.
async function readCounts(profiles, history, key) {
  const counts = [];
  for (const p of profiles) {
    const known = p.placeId || history.find((r) => r.Profile === p.name && r['Place ID'])?.['Place ID'];
    if (known) counts.push({ name: p.name, placeId: known, reviews: await reviewCount(known, key), source: 'Places API' });
    else {
      const hit = await searchPlace(p, key);
      counts.push({ name: p.name, placeId: hit.id, reviews: Number(hit.userRatingCount) || 0, source: `Places API search: ${hit.formattedAddress}` });
    }
  }
  return counts;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['out'], flags: ['no-record'] });
  if (!args.out) throw new Error('--out is required');
  const { summary } = JSON.parse(fs.readFileSync(path.join(args.out, 'production.json'), 'utf8'));
  const period = summary.period;
  const flags = [];

  // Inspection findings.
  let inspection = { byTech: {}, total: 0, window: B.inspectionWindow(period), flags: [] };
  try {
    const rows = (await leads.readSheet(ifConfig.sheet.liveId)).items;
    // Weekly findings minimum (Daniel, Dec 8, 2026): $0 for a tech under 3
    // counted findings per day worked that week.
    let minimum = null;
    const week = B.inspectionWindow(period);
    const mWeek = { start: week.from, end: week.thru };
    if (M.applies(mWeek, ifConfig)) {
      try {
        const techs = Object.values(ifConfig.technicians);
        const worked = M.daysWorked(await M.appointmentsBetween(createBriostack({ pauseMs: 900 }), mWeek.start, mWeek.end), techs);
        minimum = Object.fromEntries(M.evaluate({ rows, techs, week: mWeek, worked, config: ifConfig }).map((m) => [m.employeeId, m]));
      } catch (e) {
        flags.push(`Inspection findings weekly minimum could NOT be checked (${e.message}); bonuses paid in full. Check it by hand.`);
      }
    }
    inspection = B.inspectionBonuses(rows, ifConfig.technicians, config, period, minimum);
  } catch (e) {
    flags.push(`Inspection findings bonuses could NOT be read (${e.message}); paid $0 here. Check the Leads sheet by hand.`);
  }
  flags.push(...inspection.flags);

  // Google review pool.
  const g = config.googleReviews;
  const key = process.env.GOOGLE_PLACES_API_KEY;
  let reviews = { total: null, pool: 0, newReviews: 0, held: true, flags: [] };
  const countsFile = path.join(args.out, 'reviews.json');
  const fromFile = fs.existsSync(countsFile);
  const apiReady = g.profiles.length && key;
  if (!g.sheetId || !(fromFile || apiReady)) {
    reviews.flags.push(`Google review pool: ${!g.sheetId ? 'no Google Reviews sheet in payroll/config.json' : `no GOOGLE_PLACES_API_KEY and no $S/reviews.json (ask Daniel for the six counts)`}; $0 this week.`);
  } else {
    try {
      let counts = [];
      const history = await exportCsv(g.sheetId);
      if (fromFile) {
        // [{name, reviews, source}] read off Daniel's numbers/screenshots.
        for (const c of JSON.parse(fs.readFileSync(countsFile, 'utf8'))) {
          if (!c.name || !Number.isInteger(c.reviews) || c.reviews < 0) throw new Error(`bad entry in reviews.json: ${JSON.stringify(c)}`);
          counts.push({ name: c.name, placeId: c.placeId || '', reviews: c.reviews, source: c.source || '' });
        }
        const known = g.profiles.map((p) => p.name);
        const off = known.length ? [...counts.map((c) => c.name).filter((n) => !known.includes(n)), ...known.filter((n) => !counts.some((c) => c.name === n))] : [];
        if (off.length) throw new Error(`reviews.json doesn't match the profiles in config.json googleReviews.profiles (${off.join(', ')})`);
      } else {
        counts = await readCounts(g.profiles, history, key);
      }
      reviews = B.reviewPool(history, counts, config, period);
      if (!args['no-record']) {
        const at = new Date().toISOString();
        const keep = history.filter((r) => B.toYmd(r['Week ending']) !== period.thru);
        await writeCsv(g.sheetId, [...counts.map((c) => ({ 'Week ending': period.thru, Profile: c.name, Reviews: c.reviews, 'Read at': at, 'Place ID': c.placeId })), ...keep]);
      }
    } catch (e) {
      reviews = { total: null, pool: 0, newReviews: 0, held: true, flags: [`Google review counts could NOT be read (${e.message}); review pool $0 until it's fixed. Nothing was recorded.`] };
    }
  }
  flags.push(...reviews.flags);

  // Review shout-outs: Google Business Profile review emails in office@'s
  // Gmail for the pay period (trash too: Daniel deletes them).
  let shoutouts = [];
  try {
    const after = cal.addDays(period.from, -1).replace(/-/g, '/');
    const before = cal.addDays(period.thru, 2).replace(/-/g, '/');
    const ids = await google.listMessages(`from:businessprofile-noreply@google.com after:${after} before:${before}`, 100, { includeSpamTrash: true });
    const emails = [];
    for (const id of ids) {
      const m = await google.getMessage(id);
      emails.push({ id, date: cal.toEastern(m.internalDate).date, subject: m.subject, html: m.html });
    }
    shoutouts = B.reviewShoutouts(emails, config, period);
  } catch (e) {
    flags.push(`Google review emails could NOT be read (${e.message}); no review shout-outs this week.`);
  }

  const out = { period, inspection, reviews, shoutouts, flags };
  fs.writeFileSync(path.join(args.out, 'bonuses.json'), JSON.stringify(out, null, 2));
  const name = Object.fromEntries(config.techs.map((t) => [t.id, t.name]));
  console.log(
    JSON.stringify({
      inspectionWindow: `${inspection.window.from}..${inspection.window.thru}`,
      inspection: Object.fromEntries(Object.entries(inspection.byTech).map(([id, t]) => [name[id], t.total])),
      inspectionTotal: inspection.total,
      shoutouts: shoutouts.map((s) => `${s.person}: ${s.reviewer} (${s.date}) "${s.text}"`),
      reviewsTotal: reviews.total,
      lastWeekTotal: reviews.lastTotal ?? null,
      newReviews: reviews.newReviews,
      reviewPool: reviews.pool,
      flags,
    }),
  );
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
