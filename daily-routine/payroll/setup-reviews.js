#!/usr/bin/env node
// One-time setup for the Google review pool (Daniel, Dec 1, 2026).
//
//   node payroll/setup-reviews.js --find "Catchy Pest Solutions"
//       Lists matching Google places (name, address, place ID, review
//       count) with GOOGLE_PLACES_API_KEY, so the six Business Profiles can
//       be put in config.json googleReviews.profiles as {name, placeId}.
//   node payroll/setup-reviews.js --create-sheet
//       Creates the "Google Reviews (payroll)" sheet in office@'s Drive
//       (the routine's token can only edit files it created), shares it
//       with Daniel and prints its ID for config.json googleReviews.sheetId.
//   node payroll/setup-reviews.js --baseline counts.json --week-ending YYYY-MM-DD
//       Records starting counts ([{name, reviews}]) in that sheet for a week
//       that had no payroll run (the week before the pool starts).
// Changes no repo file; config.json is edited by hand (and committed).
require('../lead-followup/lib/proxy');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseArgs } = require('../lead-followup/lib/env');
const google = require('../lead-followup/lib/google');

const sheet = require('../inspection-findings/lib/sheet');

const ifConfig = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'inspection-findings', 'config.json'), 'utf8'));
const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const COLUMNS = ['Week ending', 'Profile', 'Reviews', 'Read at', 'Place ID'];

async function find(query) {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) throw new Error('GOOGLE_PLACES_API_KEY is not set');
  const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.userRatingCount' },
    body: JSON.stringify({ textQuery: query, pageSize: 20 }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Places search -> ${res.status} ${j.error?.message || ''}`);
  return (j.places || []).map((p) => ({ name: p.displayName?.text, address: p.formattedAddress, placeId: p.id, reviews: p.userRatingCount || 0 }));
}

async function createSheet() {
  const boundary = `b${crypto.randomBytes(12).toString('hex')}`;
  const meta = JSON.stringify({ name: 'Google Reviews (payroll)', mimeType: 'application/vnd.google-apps.spreadsheet', parents: [ifConfig.driveFolderId] });
  const csv = 'Week ending,Profile,Reviews,Read at,Place ID\r\n';
  const body = Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n--${boundary}--\r\n`);
  const auth = { Authorization: `Bearer ${await google.accessToken()}` };
  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  const file = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`creating the sheet -> ${res.status} ${file.error?.message || ''}`);
  const share = await fetch(`https://www.googleapis.com/drive/v3/files/${file.id}/permissions?sendNotificationEmail=true`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'writer', type: 'user', emailAddress: ifConfig.sheet.shareWith }),
  });
  if (!share.ok) throw new Error(`sharing the sheet -> ${share.status} ${(await share.text()).slice(0, 120)}`);
  return { id: file.id, url: file.webViewLink };
}

// Records a starting point: counts [{name, reviews}] for a week ending
// YYYY-MM-DD, replacing any rows already there for that week.
async function baseline(file, weekEnding) {
  const sheetId = config.googleReviews.sheetId;
  if (!sheetId) throw new Error('no googleReviews.sheetId in config.json');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekEnding || '')) throw new Error('--week-ending YYYY-MM-DD is required');
  const counts = JSON.parse(fs.readFileSync(file, 'utf8'));
  const auth = { Authorization: `Bearer ${await google.accessToken()}` };
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${sheetId}/export?mimeType=text/csv`, { headers: auth });
  if (!res.ok) throw new Error(`reading the sheet -> ${res.status}`);
  const [header = COLUMNS, ...rows] = sheet.parseCsv(await res.text());
  const keep = rows.filter((r) => r[header.indexOf('Week ending')] !== weekEnding).map((r) => COLUMNS.map((c) => r[header.indexOf(c)] ?? ''));
  const at = new Date().toISOString();
  const add = counts.map((c) => [weekEnding, c.name, c.reviews, at, c.placeId || '']);
  const put = await fetch(`https://www.googleapis.com/upload/drive/v3/files/${sheetId}?uploadType=media`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'text/csv' },
    body: sheet.toCsv([COLUMNS, ...add, ...keep]),
  });
  if (!put.ok) throw new Error(`writing the sheet -> ${put.status} ${(await put.text()).slice(0, 120)}`);
  return { weekEnding, profiles: counts.length, total: counts.reduce((s, c) => s + c.reviews, 0) };
}

(async () => {
  const args = parseArgs(process.argv.slice(2), { values: ['find', 'baseline', 'week-ending'], flags: ['create-sheet'] });
  if (args.find) console.log(JSON.stringify(await find(args.find), null, 2));
  else if (args['create-sheet']) console.log(JSON.stringify(await createSheet()));
  else if (args.baseline) console.log(JSON.stringify(await baseline(args.baseline, args['week-ending'])));
  else throw new Error('pass --find "<search>", --create-sheet, or --baseline counts.json --week-ending YYYY-MM-DD');
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
