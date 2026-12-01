# Weekly commission payroll

Every Thursday at 6 PM Eastern a Claude Code routine works out the week's
commissions for Daniel to enter in QuickBooks Online, then (after he
approves) DMs each person their number in Slack.

- **Technicians, 6%:** every completed visit's
  `technicianCommissionableAmount`, pooled across the six field techs and
  split by time clock hours: `6% × (team production ÷ team hours) × hours`.
- **Office, 4%:** `salesCommissionableAmount` on the completed sale visit
  of each service category, to the service's primary sales rep (Steve B,
  Shelley; Daniel shown, not DMed). The sale visit is one appointment type
  per category, set in `config.json` `commissionTypes` (Daniel, Nov 26,
  2026): Treatment for Carolina TermiteShield, WDIR Inspection for WDIR,
  Initial / One Time Visit for One Time Service, Inspection / Consultation
  for Inspection / Consultation, Initial for the rest. Leads Marketing and
  the Quote categories never count; Regular visits never count. A category
  in neither list with sales commissionable dollars is flagged. (Week of
  Nov 20, 2026 paid only Initial types and missed TermiteShield and WDIR
  sales; corrected with a separate check.)
- **Inspection findings bonus (Dec 1, 2026):** each tech's counted bonuses
  on the Inspection Findings Leads sheet (`inspection-findings/`), for the
  sheet's pay week (Thursday–Wednesday by visit date, a day behind
  payroll). Rows with Counted = no are never paid here, even with a bonus
  (the sheet's own week-total rows add them in; for Nov 12–18 that was
  $14 of the sheet's $137): they're flagged for Daniel.
- **Google review pool (Dec 1, 2026):** $10 × net new Google reviews
  across all six Business Profiles (this week's total − last week's, never
  below $0), split among the techs by clock hours. Replaces $10 to the tech
  a review names (names often didn't match customers, and Google removed
  30–50% of reviews). Counts: Places API `userRatingCount`
  (`GOOGLE_PLACES_API_KEY`); weekly history: the "Google Reviews (payroll)"
  sheet in office@'s Drive (`googleReviews.sheetId`). Setup:
  `setup-reviews.js --find "<name>"` for each profile's place ID, then
  `--create-sheet`. The first recorded week is the starting point (no pool);
  `googleReviews.startsFrom` holds the pool until the announced start.
- **QuickBooks list:** `payroll.md` starts with everyone (techs and office)
  alphabetical by last name (`last` / `fullName` in config.json), with
  commission, inspection findings, review pool and total.
- **Pay period:** Friday–Thursday. Run early for a holiday and it ends
  that day (`--thru`).

| File | What it is |
|---|---|
| `ROUTINE_PROMPT.md` | The routine's instructions |
| `config.json` | Rates, the commission appointment type per service category, techs (Briostack ID, Slack ID, time clock names), office reps |
| `collect.js` | Step 1: Briostack → `$S/production.json` |
| `bonuses.js` | Step 1b: Leads sheet + Google review counts → `$S/bonuses.json` (records this week's review counts) |
| `lib/bonuses.js` | Inspection findings totals, review pool, split by hours (tested) |
| `setup-reviews.js` | One-time: find the profiles' place IDs, create the Google Reviews sheet |
| `split.js` | Step 3: `production.json` + `hours.json` (read from the time clock screenshots) → `payroll.md`, `dms.json` |
| `lib/commission.js` | The math, period and DM text (tested in `test/payroll.test.js`) |

## Briostack findings (Nov 24, 2026)

- `technicianCommissionableAmount` and `salesCommissionableAmount` are only
  on `GET appointments/{id}`. Every list endpoint (`/appointments`, and the
  customer, service and category nested ones) returns `AppointmentPartial`
  without them; `fields`/`expand` params are ignored and the amounts can't
  be filtered on. So: one list pull for the period, then one detail call
  per done visit (~300 a week; unlimited API tier since Nov 2026).
- `price` on the appointment is not production: recurring visits are $0
  there (billed on the plan).
- The sales rep isn't on the appointment; it's `primarySalesRepId` on the
  service (`customers/{id}/services`).
- Trapping (Wildlife / Rodent) initials usually carry $0 for both
  amounts; they count if one has sales commissionable dollars.
- Appointments also have `timeIn`/`timeOut` (time on site), which is not
  clock hours; hours come from the time clock screenshots.

## Checked against last week (Nov 13–19)

Per-tech daily production matched Daniel's sheet to the dollar, except two
Thursday visits finished after he pulled the numbers. His sheet's daily
total column skipped the first tech column (Max R.), so it showed $23,254
for a week whose rows add to $28,404. Hours split for that week: $28,799
over 241.15 h → $1,727.95 to techs; office: Steve B $356.45, Shelley
$135.06.

## Running by hand

```
node payroll/collect.js --out /tmp/pay [--thru 2026-11-25]
node payroll/bonuses.js --out /tmp/pay [--no-record]
node payroll/split.js --out /tmp/pay      # after writing /tmp/pay/hours.json
npm test
```
