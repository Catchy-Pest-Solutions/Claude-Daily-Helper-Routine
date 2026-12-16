# Remediation quote app

Real-time quotes for Remediation & Specialty Services (Briostack category
12509): crawl space encapsulation and exclusion. Reps quote on site from
their phone; the customer gets a premium PDF quote by text and email within
a few minutes; "Customer said yes" sets the job up in Briostack. Built Dec
15, 2026 for quoting from Jan 1, 2027 (Daniel's decisions are in "Price
book" below).

```
rep's phone                    Apps Script relay (office@)        Claude routine
WordPress page /rep-quote/ ──> relay/Code.gs ────────────────────> ROUTINE_PROMPT.md
 checklist, photos, sizes,      stops, customer + 90-day credit,    collect.js  record, photos
 live price, voice memo         photos/memo to Drive,               (words.json by the routine)
                                submission.json, fires routine      render.js   quote.pdf
                                                                    send.js     text, email, Briostack,
"Customer said yes" ─────────> fires routine (sold) ─────────────>             Drive record, sheet, Slack
                                                                    sold.js     work order, crew days, task
```

| File | What it is |
|---|---|
| `config.json` | Test mode, reps (who may quote what), checklist, Briostack IDs, **the price book** |
| `lib/pricing.js` | The price math, shared by the page and the routine (no `&`: WordPress) |
| `lib/scope.js` | Service instruction summaries, the crew work order, supply lists |
| `lib/record.js` | The quote record, words check, customer messages, sold plan, sheet row |
| `lib/drive.js`, `lib/outbound.js` | Drive (office@'s "Remediation Quotes" folder), Briostack writes, the sheet |
| `wordpress/quote-page.html` | The rep app (source). `build.js` makes `quote-page.dist.html` to paste |
| `relay/Code.gs` | The Apps Script web app the page talks to |
| `templates/quote.html`, `templates/workorder.html` | The customer PDF and the crew work order |
| `collect.js`, `render.js`, `send.js`, `sold.js` | The routine's steps (`ROUTINE_PROMPT.md`) |

## The rep app

The rep opens their own link (`catchypestsolutions.com/rep-quote/?k=<key>`,
saved to the home screen). `?k=demo` runs it on a sample customer with
nothing saved, for training.

1. **Home**: their open Inspection & Quote visits (theirs and unassigned,
   two weeks back and ahead; Daniel sees all), any customer by ID, their
   sent quotes with a "Customer said yes" button.
2. **Customer**: plans, the 90-day credit, homeowner home or not.
3. **Checklist**: every item Clear / Problem / Couldn't check. A problem
   needs at least one photo (lots are better: they go on the PDF) and a
   note; moisture needs the reading. Clear items need no photo.
4. **Encapsulation**: length x width (extra sections for L-shaped
   crawls), height, vents, piers, old insulation, debris, access door,
   drain trench, where the dehumidifier drains.
5. **Exclusion**: length x width, stories, condition, counts (garage doors,
   exhaust vents, foundation vents, dig barrier feet, gable vents, ridge
   vent feet), foundation/siding/roof for the crew.
6. **The quote**: both options live, as the customer will see them, plus
   ladder, hazards and crew notes.
7. **Voice memo**: about a minute, with talking points from the problems.
8. **Send**: waits for uploads, then submits.

Steve H only sees the encapsulation steps (`reps[].scopes`). The page
saves the draft on the phone, so a dropped signal or a closed tab loses
nothing; photos upload as they're taken (shrunk to 1600 px).

## Price book (`config.json` `pricing`)

Starting numbers, Daniel's calls from Dec 15, 2026 unless marked:

- **Two options**: Essential Protection (the minimum) and Complete
  Protection (the full recommendation, shown first). No discounts.
- **Encapsulation** (minimum $5,000): 20 mil liner floor and walls with 15%
  overlap at $2.25/sq ft (x1.25 under 24" tall), Bora-Care with Mold-Care on
  every job, dehumidifier in both options ($2,500; $2,900 over 2,200 sq ft),
  vents $45, old insulation $1/sq ft, debris $0.25-0.75/sq ft. Complete adds
  wall insulation ($1.50/sq ft), sump pump with the floor graded to it
  ($1,500 + $20/ft of trench), piers ($40), a new access door ($350).
- **Exclusion** (minimum $350): Essential is everything from the foundation
  up to the windows ($7 per foot of perimeter x condition, plus garage door
  seals $150, exhaust vent guards $60, foundation vents $45, dig barrier
  $18/ft). Complete adds the windows to the roof ($8/ft x stories x
  condition, gable vents $75, ridge vent guard $4/ft). No drilling into the
  roof, 32 ft ladder limit, no door sweeps, one-way doors never quoted.
  Foundation vents aren't charged twice when encapsulation is quoted too.
- **Warranty**: annual fee 10% of the work, capped at $299 (a $99 floor is
  Claude's suggestion). Jobs of $1,000+: 5 years, years 2-5 built into the
  price (4 x the fee), renewing after; under $1,000: 1 year.
- **Credit**: everything paid on the account in the last 90 days comes off
  jobs of $1,000+, capped at 10% of the price (Claude's suggestion).
- **Payments**: under $1,000, pay when done, no deposit. $1,000+: a 25%
  deposit to get on the schedule, then either the balance when done or the
  in-house monthly plan (50% when done, the rest over 3 months, card and
  checking on file). No financing company.
- Quotes are good for 90 days. Encapsulation jobs start March 1, 2027;
  exclusion jobs Jan 4, 2027 (`briostack.jobsFrom`).

**Changing a price**: edit `config.json`, bump `pricing.version`, run
`node daily-routine/remediation-quote/build.js` and repaste the page. The
routine refuses quotes made with an older price book (the rep's price and
the PDF can never disagree).

## Briostack (tested on test customer #19696, Dec 15, 2026)

- Service **instructions hold at most 255 characters** (a longer PATCH is a
  400). The service gets a short summary; the full quote is the PDF on the
  Documents tab and the crew work order a technicians-only PDF there (and
  in the office task). (This also broke the inspection findings routine's
  Inspection & Quote bookings, fixed the same day; they are now unassigned
  too.)
- An appointment's `price` can be set on POST and PATCH; the service's
  amounts are read-only. Sold jobs: one Initial (13026) appointment per crew
  day, 8 hours, no technician, the whole price on the last day.
- Invoices filter by `serviceId` and `invoiceDate>="YYYY-MM-DDT00:00:00-05:00"`
  (a bare date is a 400); the 90-day credit sums `paidAmount`.
- A Communications entry's type must match its contact method
  (EMAIL_COMMUNICATION with the email, SMS with the phone).
- There's no e-signature API: the rep sends the agreement from the tech app.

## Setting it up

1. **Drive**: nothing to do. The folder "Remediation Quotes" and the sheet
   "Remediation Quotes" already exist in office@'s Drive (made by the test
   run).
2. **Apps Script** (as office@): new project "Remediation Quote App", paste
   `relay/Code.gs`, set the Script Properties listed at the top of the file
   (the Google client ID, secret and refresh token are the routine's
   `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`), run
   `authorize` once (it makes each rep's link and logs them), then Deploy >
   Web app (Execute as: Me, Who has access: Anyone). The links live in
   Drive "Remediation Quotes/rep-links.json"; the daily route DM puts each
   rep's link in their Slack.
3. **The routine**: a new Claude routine with `ROUTINE_PROMPT.md` as its
   instructions, the same environment as the cancel form (Briostack, Google,
   Textable, INSPECTION_TEST_PHONE/EMAIL) and the Slack connector. Put its
   Fire URL and token in `ROUTINE_URL` / `ROUTINE_TOKEN`.
4. **WordPress**: `node daily-routine/remediation-quote/build.js --url <web
   app URL>`, then a new page `/rep-quote/` (noindex, not in a menu) with one
   Custom HTML block holding `wordpress/quote-page.dist.html`.
5. **Test** with `?k=<Daniel's key>` on test customer 19696: send, check the
   text, email, PDF, Briostack and Slack; tap "Customer said yes".
6. **Go live**: `config.json` `testMode` false and `TEST_MODE` = `false` in
   Script Properties.

## Later (phase 2)

- AI nurture texts and emails after the quote (educational, not salesy).
- The rep's call list (same day, +3 days, +3 weeks) in the daily route DM.
- Every new Critter Control customer gets an Inspection & Quote visit.
- Attic insulation (blown-in, sanitize) as a third scope.
