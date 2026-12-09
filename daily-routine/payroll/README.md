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
- **Remediation & Specialty Services (Dec 7, 2026):** encapsulations,
  major exclusion work, attic insulation removal and replacement. Every
  visit in a category listed in `config.json` `excludedCategories` is left
  out of technician production and office commission (matched ignoring
  case, spacing and "&" vs "and"). `payroll.md` totals the category's
  completed visits every week (price, technician and sales commissionable,
  tech, sales rep) because Daniel pays Joey 20% on these jobs himself. A
  category named like "remediation" or "specialty" that isn't listed is
  flagged and still counted.
- **Inspection findings bonus (Dec 1, 2026):** every bonus on the
  Inspection Findings Leads sheet (`inspection-findings/`) for the sheet's
  pay week (Thursday–Wednesday by visit date, a day behind payroll),
  including rows marked Counted = no that carry a bonus (Daniel: pay them;
  this matches the sheet's week-total rows. For Nov 12–18 those rows were
  $14 of the sheet's $137). Note: the inspection routine's own Thursday
  Slack summary and tech notes still count only Counted = yes.
  **Weekly minimum (Daniel, Dec 8, 2026; from the sheet week starting Thu
  Dec 10):** a tech with fewer than 3 counted findings (findings on rows
  with a bonus) per day worked (days with a completed Briostack
  appointment as primary tech) is paid $0 for the week, with a flag
  (`inspection-findings/lib/minimum.js`). If Briostack can't be read the
  bonus is paid in full and flagged.
- **Google review pool (Dec 1, 2026; from the pay period starting Fri Nov
  27):** $10 × new Google reviews across all six Business Profiles, split
  among the techs by clock hours. New = this week's total − the highest
  total of any earlier week (removed reviews don't come back), never below
  $0. Replaces $10 to the tech a review names (names often didn't match
  customers, and Google removed 30–50% of reviews). Counts: Places API
  `userRatingCount` with `GOOGLE_PLACES_API_KEY` (Google Cloud project
  "Catchy Payroll", key restricted to Places API (New), 50 requests/day
  quotas; about 26 lookups a month, inside the 1,000 free). The six
  profiles (Daniel's Business Profile list, Dec 2, 2026) are in
  `googleReviews.profiles` by business name + address; each is found by
  Text Search the first time (matched on street number + ZIP, since two
  share the name "Catchy Pest Solutions") and its place ID is kept in the
  sheet. Fallback: Daniel's numbers in `$S/reviews.json`. Not web search
  (Google Maps is blocked from the routine's environment; search numbers
  are stale). Weekly history: the "Google Reviews
  (payroll)" sheet in office@'s Drive (`googleReviews.sheetId`, created
  Dec 1, 2026). `setup-reviews.js --baseline` records a starting count for
  a week with no payroll run.
- **Review shout-outs (Dec 3, 2026):** `bonuses.js` reads the pay
  period's Google Business Profile review emails
  (`businessprofile-noreply@google.com`, office@'s Gmail, trash included:
  Daniel deletes them) and finds reviews naming a tech or Shelley by first
  name ("Steve" = Steve H.). They're quoted in that person's payroll DM,
  same message. Limits of the emails: long reviews are cut off ("..."), a
  digest lists at most 5 reviews, no stars per review; the routine drops
  any that isn't praise (`$S/shoutouts-drop.json`). Checked Dec 3 on Nov 27
  – Dec 3: Joey (h.m. rowe), Max (Jason Trent), Steve H. (Stephanie Nicole).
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
| `bonuses.js` | Leads sheet + `$S/reviews.json` (Daniel's review counts) → `$S/bonuses.json`; records this week's review counts |
| `lib/bonuses.js` | Inspection findings totals, review pool, split by hours (tested) |
| `setup-reviews.js` | Setup: create the Google Reviews sheet, record a starting count, find place IDs (API key needed) |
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
