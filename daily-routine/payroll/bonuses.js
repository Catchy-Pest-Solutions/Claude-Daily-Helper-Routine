#!/usr/bin/env node
// Step 1b of the weekly payroll: the two tech bonuses (Daniel, Dec 1, 2026).
//
//   node payroll/bonuses.js --out $S [--no-record]
//
// Needs $S/production.json (collect.js) for the pay period.
// - Inspection findings: reads the Leads sheet (inspection-findings
//   config.json sheet.liveId) through office@'s Drive token and totals each
//   tech's counted bonuses for the sheet's pay week (a day behind payroll).
// - Google review pool: reads each Business Profile's review count
//   (userRatingCount) from the Places API with GOOGLE_PLACES_API_KEY,
//   compares the total with the last recorded week in the Google Reviews
//   sheet (config.googleReviews.sheetId) and records this week's counts
//   there (one row per profile, replacing this period's rows on a rerun).
//   --no-record reads without writing.
// Writes $S/bonuses.json, prints one JSON line. Sends nothing. If a part
// can't run (no key, no profiles), it says so in flags and pays $0 for it.
require('../lead-followup/lib/proxy');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('../lead-followup/lib/env');
const google = require('../lead-followup/lib/google');
const leads = require('../inspection-findings/lib/sheet');
const B = require('./lib/bonuses');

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
    inspection = B.inspectionBonuses(rows, ifConfig.technicians, config, period);
  } catch (e) {
    flags.push(`Inspection findings bonuses could NOT be read (${e.message}); paid $0 here. Check the Leads sheet by hand.`);
  }
  flags.push(...inspection.flags);

  // Google review pool.
  const g = config.googleReviews;
  const key = process.env.GOOGLE_PLACES_API_KEY;
  let reviews = { total: null, pool: 0, newReviews: 0, held: true, flags: [] };
  if (!g.profiles.length || !key || !g.sheetId) {
    reviews.flags.push(`Google review pool not set up yet (${[!g.profiles.length && 'no profiles in payroll/config.json', !key && 'no GOOGLE_PLACES_API_KEY', !g.sheetId && 'no Google Reviews sheet'].filter(Boolean).join(', ')}); $0 this week.`);
  } else {
    try {
      const counts = [];
      for (const p of g.profiles) counts.push({ name: p.name, placeId: p.placeId, reviews: await reviewCount(p.placeId, key) });
      const history = await exportCsv(g.sheetId);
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

  const out = { period, inspection, reviews, flags };
  fs.writeFileSync(path.join(args.out, 'bonuses.json'), JSON.stringify(out, null, 2));
  const name = Object.fromEntries(config.techs.map((t) => [t.id, t.name]));
  console.log(
    JSON.stringify({
      inspectionWindow: `${inspection.window.from}..${inspection.window.thru}`,
      inspection: Object.fromEntries(Object.entries(inspection.byTech).map(([id, t]) => [name[id], t.total])),
      inspectionTotal: inspection.total,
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
