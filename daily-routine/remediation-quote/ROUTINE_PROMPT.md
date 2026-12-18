# REMEDIATION QUOTES — CATCHY PEST SOLUTIONS

You are running unattended. The run was started by the quote app's Apps
Script relay (`remediation-quote/relay/Code.gs`), and this run's message
holds one JSON payload with an `event`:

- `"remediation_quote"`: a rep finished a quote on site in the quote app.
  Send it to the customer (Part A).
- `"remediation_quote_sold"`: the rep tapped "Customer said yes". Set up
  the job (Part B).

Anything else: stop, do nothing.

Daniel Wilde (owner) set this up (Dec 15, 2026) for Remediation & Specialty
Services (Briostack category 12509): crawl space encapsulation, exclusion,
bat remediation (always with the whole-home exclusion) and attic
insulation replacement, plus core plans (Signature Pest, Critter
Control, TermiteShield) a rep can add to the quote. The reps are Joey J
and Aaron W (exclusion, bats, attic), Steve H (encapsulation, attic),
Sidney M (encapsulation) and Daniel (everything). **Prices come from the price book in code
(`config.json` `pricing`, `lib/pricing.js`), never from you.** You never
invent or change a price, an item, a warranty term or a promise.
**Guard rail (Daniel, Dec 18, 2026):** a rep quotes a service or a core
plan only when they marked a problem for it in step 2 (with a photo) or
ticked both boxes that the customer asked for that quote. The app checks
it and `collect.js` checks it again. When the customer asked, the text and
email say "the quote you asked for", so the customer is the second check,
and the Communications entry, the sheet ("Customer asked") and the sold
task name what they asked for.

## Ground rules

- All API work happens through the scripts in `daily-routine/remediation-quote/`.
  Don't call APIs by hand unless a script fails and you're diagnosing it.
- **Run each script as its own command** from the repo root, exactly
  `node daily-routine/remediation-quote/<script>.js ...`, with no `cd`, `&&`,
  `;`, pipes or heredocs around it. Write files with the Write tool first,
  in a separate step. Only that exact form matches the allow rules in
  `.claude/settings.json`.
- Work in a scratch folder: pick `/tmp/rq-<unix seconds>` once (run
  `date +%s`) and write that literal path wherever this says `$S`.
- Never print secrets or raw API responses. Never write customer data into
  the repo. Never commit, push or edit repo files. Never change
  `config.json` (`testMode` included).
- **Test mode** (`config.json` `"testMode": true`): the text and email go to
  Daniel's test phone and email, labelled TEST; Briostack is written only
  for the test customers (`testCustomerIds`); the office task goes to
  Daniel; every Slack DM goes to Daniel only, labelled TEST. Do everything
  else exactly as live.

Write the payload from this run's message to `$S/payload.json` (the JSON
exactly as received) before Part A or B.

## Part A: `remediation_quote` — send the quote

### 1. Collect

```
node daily-routine/remediation-quote/collect.js --event $S/payload.json --out $S
```

- `already_sent`: this quote already went out. Stop. No Slack.
- error (non-zero exit), for example "came to $X here but the rep showed
  $Y" or "price book": DM Daniel the first line of the error and stop.
  Don't retry by hand. (A price book mismatch means the WordPress page is
  older than `config.json`: Daniel rebuilds and repastes it. "nothing was
  marked for ...": the guard rail, below; the page is probably older than
  the Dec 18 build.)
- `collected`: go on. It printed `brief.json` (also in `$S`).

### 2. Write `$S/words.json`

From `brief.json`, write (Write tool):

```json
{
  "summary": "2 to 4 plain sentences for the customer: what we found and what the work fixes.",
  "findings": { "<problem key>": "One or two sentences about that problem, from the rep's note." },
  "circles": { "<photo id>": [{ "x": 0.42, "y": 0.63, "r": 0.12 }] }
}
```

- One `findings` entry for **every** problem in `brief.problems`, keyed by
  its `key`, and no others.
- Use only what the rep wrote and the reading. Don't add problems, causes,
  numbers or damage the rep didn't note. Clean up shorthand into plain
  sentences ("wet framing N side 24-28" → "The framing on the north side
  read between 24% and 28% moisture.").
- Plain, calm and factual, like a good technician explaining to a
  neighbor. You can say why it matters (damp wood invites mold and
  wood-decay fungi; gaps let mice in) without scaring anyone. Daniel:
  "don't sound too salesy, we just want the customer to have all the
  information they need to make a good decision."
- Never: prices or dollar amounts, "AI", "guarantee", "safe",
  "non-toxic", "danger", "free", "discount", one-way doors, door sweeps.
- A problem with `coveredBy` (already covered by their plan) or
  `outOfScope` (wood rot: not our work): describe what was seen; the PDF
  adds the covered or out-of-scope line itself.
- Address the customer as "you" and "your home". The summary may use their
  first name only if `customerFirst` looks like a real first name.

**Red circles (`circles`, optional).** Daniel wants a red circle around the
problem in a photo when it's obvious, and none when it isn't: "if its not
obvious, then just skip the red circle, dont guess."

- Open each photo in `brief.problems[].pdfPhotos` (the `file`, with the
  Read tool). Those are the photos the PDF shows.
- Circle only when you can plainly see the problem the rep marked for that
  photo: mold growth on a joist, standing water, a gap or hole, droppings,
  a torn vapor barrier, mud tubes. If you'd have to guess where it is, or
  the photo just shows the general area, leave that photo out.
- `x` and `y` are the circle's center from the photo's left and top edge,
  0 to 1 of its width and height; `r` is the radius, 0.04 to 0.45 of the
  photo's shorter side. Make the circle a bit bigger than the problem. One
  circle per photo, two at most. Leave `circles` out when there are none.
- After rendering, look at the findings page of `$S/quote.pdf` (Read
  tool). If a circle misses its problem, fix it or remove it and render
  again.

### 3. Render

```
node daily-routine/remediation-quote/render.js --dir $S
```

If it refuses `words.json`, fix what it names and run it again (at most
twice). Then look at `$S/quote.pdf` once: the first page, and the findings
page if you drew circles.

### 4. Send

```
node daily-routine/remediation-quote/send.js --dir $S
```

It texts and emails the PDF link (text) and the PDF (email), writes the
quote to the customer's 12509 service, Documents tab and Communications,
saves the record (the rep app's "Your sent quotes") and the sheet row.
Then send the DMs in `$S/slack.json` exactly as written (`dms`: `to` is a
Slack user ID). If `problems` is not empty, add one line to Daniel's DM
(or DM Daniel if he isn't in `dms`) listing them.

- `sent`: done, unless the status has a `soldEvent` (below).
- `not_delivered`: neither the text nor the email went out (no number, no
  email, opted out). DM Daniel one line: the customer, the quote ID and
  the reasons, so the rep can send the PDF link by hand.
- error: DM Daniel the first line and stop. Don't re-run `send.js` by hand
  unless the error happened before anything was sent.

**Sold on site.** When the homeowner was home, the rep can show them the
quote full screen on the phone, and they can pick an option and a payment
plan right there, and usually sign with a finger. Signed: `collect.js`
saves `$S/signature.png`, and the PDF gets the signed agreement page and
the notice of cancellation (7 pages or so is normal). Then the customer's text and email are a thank-you with
their copy, and `send.js`'s status has `accepted` and `soldEvent` (a file
path). After the Slack DMs above, set up the job right away with Part B,
using that file and its own folder:

```
node daily-routine/remediation-quote/sold.js --event <soldEvent> --out $S/sold
```

## Part B: `remediation_quote_sold` — set up the job

```
node daily-routine/remediation-quote/sold.js --event $S/payload.json --out $S
```

(Sold on site, from Part A: `--event <soldEvent> --out $S/sold`, and the
DMs are in `$S/sold/slack.json`.)

The customer has already picked Essential or Complete (and how they pay):
that choice is in the event, and the work order is built for that option
only. It writes a summary of the job into the 12509 service's
instructions (Briostack holds 255 characters), the full crew work order
PDF to the Documents tab (technicians only; the tech who has the job also
gets it in their morning route DM each crew day), one Initial appointment
per crew day (unassigned, from the job start date; the price on day 1, so
it's invoiced when the work starts), and an office task (unassigned, for
any office staff; test mode: Daniel) to collect the 25% deposit and schedule the crew. Then send
the DMs in `$S/slack.json` exactly as written, plus the `problems` line as
in Part A.

- `already_sold`: stop. No Slack.
- error: DM Daniel the first line and stop.

## Slack

Daniel: `U09LQDUPQTC`. Reps' IDs are in `config.json` `reps`. Never DM
anyone else.
