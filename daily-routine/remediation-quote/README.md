# Remediation quote app

Real-time quotes for Remediation & Specialty Services (Briostack category
12509): crawl space encapsulation, exclusion, bat remediation and attic
insulation, plus core plans. Reps quote on site from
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
saved to the home screen). Adding `&c=<customer ID>` opens that customer
straight away: the morning route DM puts that link under each Inspection
and Quote stop on the rep's route.
`?k=demo` runs it on a sample customer with nothing saved, for training.

1. **Home**: their open Inspection & Quote visits (theirs and unassigned,
   two weeks back and ahead; Daniel sees all), any customer by ID, their
   sent quotes with a "Customer said yes" button.
2. **Customer**: plans, the 90-day credit, homeowner home or not.
3. **Checklist**, by service (Daniel, Dec 16): Crawl Space Encapsulation,
   Professional Exclusion, Bat Remediation, Attic Insulation Replacement,
   then Core services
   (insects, animals inside, termites: what Signature Pest, Critter Control
   and TermiteShield take care of). Every item Clear / Problem / Couldn't
   check. A problem needs at least one photo (lots are better: they go on
   the PDF) and a note; moisture needs the reading. Clear items need no
   photo.
4. **Encapsulation**: length x width (extra sections for L-shaped
   crawls), height, vents, piers, old insulation, debris, access door,
   drain trench, where the dehumidifier drains. "Remove section" takes an
   added L section off.
5. **Exclusion**: length x width, stories, condition, counts (garage doors,
   exhaust vents, foundation vents to cover with a steel guard, foundation
   vents to replace, dig barrier feet, gable vents, ridge vent feet), the
   roof (shingle or metal, plus steep yes/no: steep and metal each add roof
   safety pay to Complete), foundation and siding for the crew. A "?" next
   to a field opens a short explanation (what a gable or ridge vent is, how
   to measure the ridge vent, and so on).
4a. **Bat remediation** (Dec 17): one-way tube spots, nesting sites, and
   the attic floor for Complete's attic cleanup (not needed when Attic
   Insulation Replacement is quoted too). Turning bats on turns exclusion
   on: a bat job is always the whole-home exclusion, so the next screen
   says both options seal to the roof (and the app won't let exclusion go
   off while bats are on).
5a. **Attic insulation**: attic floor sq ft, remove the old insulation or
   top it up, sanitize or not.
5b. **Core services**: add Signature Pest, Critter Control or TermiteShield
   (home size for TermiteShield) to the quote; the app shows each price.
   A plan the customer already has (or Catchy Club) is hidden from the
   rep: its checklist item and card don't show, and the step is skipped
   when no plan is left (Daniel, Dec 16).
6. **The quote**: both options live, plus ladder, hazards (brittle shingles,
   tight crawl) and crew notes.
7. **Show the customer** (only when the homeowner is home): a clean full
   screen of both options for the customer to look at on the rep's phone:
   what was found (with photos), Complete (recommended) and Essential,
   warranty, payment plans, and any core plans under "Add to your
   protection" (tap to add). The customer can tap an option, pick how to
   pay and say yes right there; or "Not today, send the quote". After a
   yes, the customer signs with a finger (name, signature, the 3-day
   cancellation statement in bold). The PDF they get is then the signed
   agreement: an "Accepted and signed" page and two copies of the notice
   of cancellation, and the office doesn't send an e-signature. Or "sign
   later": the office sends the agreement for e-signature.
8. **Voice memo**: about a minute, with talking points from the problems.
9. **Send**: waits for uploads, then submits. The Sent screen tells the
   rep to call now while on site if there's time; a few days later
   (`callDays`) their morning route DM lists the quote under "📞 Quotes to
   follow up on today" until it's sold. The rep answers questions and gets
   the yes; the office confirms the day and takes payment. Sold on site: the customer's
   text and email are a thank-you with their copy (no follow-up calls), and
   the routine books the job right after (no "Customer said yes" tap). If
   the rep changes a measurement after the customer said yes, the app makes
   them show the customer again.

Each rep only sees the services they quote (`reps[].scopes`, Dec 18,
2026): encapsulation is Steve H and Sidney M; exclusion and bats (bats
always with the whole-home exclusion) are Joey J and Aaron W; attic is
Joey, Aaron and Steve H; Daniel sees everything. Every rep can add core
plans.

Guard rail (Daniel, Dec 18, 2026): every service and core plan on a
quote needs a reason. Either a problem is marked for it in step 2, with a
photo (a bat problem also covers the bat job's exclusion; insects, critters
and termites point to Signature, Critter Control and TermiteShield), or
the rep ticks "The customer asked for a ... quote" and then "I confirm
<first name> asked me for this quote today". Until one of those, the
service screen shows the boxes and Next won't go on.
`lib/pricing.js` `quoteReasons` runs in the app and again in
`buildRecord`, which refuses a quote without a reason. The record keeps
`reasons` (found, asked or bat job). When everything was asked for, the
customer's text and email say "the quote you asked for". The
Communications entry, the sheet's "Customer asked" column and the sold
task name what was asked for. The page
saves the draft on the phone, so a dropped signal or a closed tab loses
nothing; photos upload as they're taken (shrunk to 1600 px).

## Price book (`config.json` `pricing`)

Starting numbers, Daniel's calls from Dec 15, 2026 unless marked:

- **Two options**: Essential Protection (the minimum) and Complete
  Protection (the full recommendation, shown first). No discounts.
- **Encapsulation** (minimum $5,000): 20 mil liner floor and walls with 15%
  overlap at $2.60/sq ft (raised from $2.25 on Dec 16 for margin) (x1.25 under 24" tall), Bora-Care with Mold-Care on
  every job, dehumidifier in both options ($2,500; $2,900 over 2,200 sq ft),
  vents sealed $45, old insulation $1/sq ft, debris $0.25-0.75/sq ft. Complete adds
  wall insulation ($1.50/sq ft), sump pump with the floor graded to it
  ($1,500 + $20/ft of trench), piers ($40), a new access door ($350).
- **Exclusion** (minimum $350): Essential is everything from the foundation
  up to the windows ($7 per foot of perimeter x condition, plus garage door
  seals $150, exhaust vent guards $60, a steel vent guard over a foundation
  vent $45 (HY-Guard VentGuard style, Daniel Dec 16), a new screened
  foundation vent $95, dig barrier $18/ft). Complete adds the windows to the
  roof ($8/ft x stories x condition, gable vents $75, ridge vent guard
  $4/ft) and roof safety pay: steep $200, metal $300, a steep metal roof
  both ($500) (harnesses and fall protection; metal is slick even dry), $0
  for an ordinary shingle roof.
  No drilling into the roof, 32 ft ladder limit, no door sweeps, one-way
  doors only on a bat job. Foundation vents aren't charged twice when
  encapsulation is quoted too.
- **Attic insulation replacement** (minimum $2,500; Claude's starting
  numbers, Daniel Dec 16 "use these to start"), per sq ft of attic floor:
  vacuum out the old insulation $1.75, sanitize and deodorize $0.50, blow in
  R-38 $1.85 (Essential) or R-49 $2.35 (Complete). Complete also air seals
  the top plates and openings ($1.00/sq ft) and adds an insulated hatch
  cover ($395). Every rep quotes it. Jobs from Jan 4, 2027.
- **Bat remediation** (`pricing.bat`, Dec 17: Claude's starting numbers,
  "use these to start"): always the whole-home exclusion at the exclusion
  rates (foundation to the roof in both options, roof pay included), plus
  one-way bat tubes $75 each, cleaning and sanitizing every nesting site
  $350 each (always), and a return visit about 2 weeks later to take the
  tubes down and seal those spots $250; the bat work is at least $750.
  Complete adds the attic cleanup at the attic rates: vacuum out the
  guano-soiled insulation, sanitize the attic, blow in R-49 (skipped when
  Attic Insulation Replacement is on the quote, which does that work).
  5-year warranty like the rest. Sold: the crew days, then a $0 return
  visit appointment ~14 days after the last one (`briostack.batVisitHours`,
  unassigned). May through July young bats can't fly: a job starting then
  gets no tubes on the first visit (the crew seals everything but the
  nesting entry), a tube visit on the first business day from August 1 and
  the return visit 2 weeks after that. Bats never get harmed (protected in
  NC). The inspection findings routine no longer prices bats: a bat post
  books an Inspection & Quote visit that says to quote it here.
- **Core plans** (`pricing.core`, Daniel's 2027 price sheet, Dec 18):
  Signature Pest ($297), Critter Control (small rodents $347 or wildlife
  $447, the rep picks) and TermiteShield (home size S $597, M $697, L
  $797, the rep taps; over 5,000 sq ft: custom, left off) at the 12-month
  prices, separate from the remediation price (not in the warranty,
  credit, deposit or monthly plan). Buy one, get any other 40% off: an
  added plan is 40% off the no-contract price ($208, $238 / $298, $388 /
  $448 / $508) with no contract. A customer with a plan already gets the
  added price on each; otherwise the priciest one picked is the 12-month
  price and the rest added. Critter Control never includes exclusion. The
  PDF gives them their own "Plans you can add" page; a plan the customer
  takes goes in the office task (12-month agreement, or no contract for an
  added plan, with its plan agreement for e-signature; the remediation
  agreement doesn't cover it).
- **Warranty renewal price** (Daniel, Dec 16: "simple good system"): 10%
  of the work, rounded to a price ending in 9, never under $99 or over
  $299 ($2,160 of work renews at $219; $8,000 at $299). Jobs of $1,000+:
  5 years, years 2-5 built into the price (4 x the fee), then it renews
  yearly at that fee; under $1,000: 1 year.
- **Credit**: everything paid on the account in the last 90 days comes off
  jobs of $1,000+, capped at 10% of the price (Claude's suggestion).
- **Payments**: under $1,000, pay when done, no deposit. $1,000+: a 25%
  deposit to get on the schedule, then either the balance when done or the
  in-house monthly plan (about 50% when done, the rest in 3 **equal**
  monthly payments, since Briostack payment plans charge the same amount
  each month; the payment when done takes the odd dollars; card and
  checking on file). No financing company.
- Quotes are good for 90 days. Encapsulation jobs start March 1, 2027;
  exclusion, bat and attic jobs Jan 4, 2027 (`briostack.jobsFrom`).

**Changing a price**: edit `config.json`, bump `pricing.version`, run
`node daily-routine/remediation-quote/build.js` and repaste the page. The
routine refuses quotes made with an older price book (the rep's price and
the PDF can never disagree).

## The PDF

`render.js` fills `templates/quote.html`: the options and payments, a
comparison table, what the rep found (up to 3 photos per problem, each
shown whole, never cropped), the warranty and how to say yes, and a
**scope of work page** (Daniel, Dec 17): "What our work covers, and what it
doesn't", a box per service quoted (what it does, what's not included),
the rules for every service (not contractors, roofers, plumbers,
electricians or HVAC; no foundation or structural work; no roof or ceiling
work; no promise of a pest-free or mold-free home; the warranty covers our
work, not never seeing a pest) and a link to the website's Terms and
Conditions. The wording is in `config.json` `scopeOfWork` (have an
attorney read it before launch); the signed agreement, the phone's
signing card (a "What the work covers" panel) and the email point to it.
An option card lists at most 12 items; past that the longest service's
smallest lines give way ("6 more, all listed side by side"). The routine
writes the customer-facing sentences (`words.json`) and, where a problem is
plain to see in a photo, a red circle around it (`circles`: center and
radius as fractions of the photo). No circle when it isn't obvious
(Daniel, Dec 16: "dont guess"); `checkWords` refuses circles off a problem
photo or outside the picture.

## Briostack (tested on test customer #19696, Dec 15, 2026)

- Service **instructions hold at most 255 characters** (a longer PATCH is a
  400). The service gets a summary packed with the scope (quote: both
  options; sold: the chosen option's work, crew days, deposit, safety);
  the full quote is the PDF on the Documents tab and the crew work order a
  technicians-only PDF there. On each crew day the tech who has the job
  gets the full work order in their morning route DM. The office task only
  says what the office does (deposit, scheduling). (This also broke the inspection findings routine's
  Inspection & Quote bookings, fixed the same day; they are now unassigned
  too.)
- An appointment's `price` can be set on POST and PATCH; the service's
  amounts are read-only. Sold jobs: one Initial (13026) appointment per crew
  day, 8 hours, no technician, the whole price on day 1 (Daniel, Dec 16:
  "invoice when the work is started, day 1"). The work order is only made
  once the customer has picked Essential or Complete (the sold step).
- Invoices filter by `serviceId` and `invoiceDate>="YYYY-MM-DDT00:00:00-05:00"`
  (a bare date is a 400); the 90-day credit sums `paidAmount`.
- A Communications entry's type must match its contact method
  (EMAIL_COMMUNICATION with the email, SMS with the phone).
- There's no e-signature API. Signed on site: the signed PDF ("Signed
  agreement RQ-...") is the agreement, on the Documents tab. Otherwise the
  office task's first step is to send the service agreement for
  e-signature, with the option, price, payment plan and warranty written
  out. The office task (unassigned) is: 1. the agreement, 2. the deposit,
  3. scheduling. Signed on site, no crew day is booked before the
  cancellation period ends (3 business days, counted without weekends or
  office holidays).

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
   Drive "Remediation Quotes/rep-links.json"; the daily route DM uses them
   for the link under each Inspection and Quote stop.
3. **The routine**: a new Claude routine with `ROUTINE_PROMPT.md` as its
   instructions, the same environment as the cancel form (Briostack, Google,
   Textable, INSPECTION_TEST_PHONE/EMAIL) and the Slack connector. Put its
   Fire URL and token in `ROUTINE_URL` / `ROUTINE_TOKEN`.
4. **WordPress**: `node daily-routine/remediation-quote/build.js --url <web
   app URL>`, then a new page `/rep-quote/` (noindex, not in a menu) with one
   Custom HTML block holding `wordpress/quote-page.dist.html`.
5. **Test** with `?k=<Daniel's key>` on test customer 19696: send, check the
   text, email, PDF, Briostack and Slack; tap "Customer said yes". Then a
   second quote with "homeowner home" = yes, and accept it on the "Show the
   customer" screen.
6. **Go live**: `config.json` `testMode` false and `TEST_MODE` = `false` in
   Script Properties.

## Later (phase 2)

- AI nurture texts and emails after the quote (educational, not salesy).
- Every new Critter Control customer gets an Inspection & Quote visit.
