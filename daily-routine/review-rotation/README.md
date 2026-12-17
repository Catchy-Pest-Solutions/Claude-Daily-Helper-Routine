# Google review rotation

Spreads Google reviews evenly over the Business Profiles a little every day,
instead of pointing every review request at one profile and switching it
around, which brought reviews in batches that Google flagged and removed
(Daniel, Dec 14, 2026).

**Live since Dec 14, 2026.** All 15 review notifications updated by Daniel;
first confirmed send that afternoon (General Pest Regular, text and email,
`?s=gp-regular&c=17583`, so `${customerId}` fills in).

## How it works

1. After every completed appointment (all but daily wildlife trapping),
   Briostack sends its "Review - ..." text and email as before. The only
   change is the link: one permanent link per template,
   `https://catchypestsolutions.com/review/?s=<template>&c=${customerId}`.
2. The WordPress page `/review/` (`wordpress/review-page.html`) asks the
   Apps Script (`relay/Code.gs`, bound to the "Review Rotation" Sheet) which
   profile to open, then sends the customer straight to that profile's
   "write a review" box on Google.
3. The Apps Script picks:
   - **Same visit, same profile.** Sent somewhere in the last 21 days? Same
     profile again. This covers the text plus the email, two services on
     one visit (Briostack sends a request per service, a second apart) and
     a link opened twice.
   - **Never the same profile twice in a row.** Otherwise a profile this
     customer hasn't been sent to yet. Once they've had every active one,
     the one they had longest ago. A regular customer (a visit every 10
     weeks, about 5 a year) gets each of the 5 active profiles once a year.
     Google keeps only one review per person per profile, so a repeat
     would just overwrite their old review.
   - **Even, steady growth.** Among those, the profile sent the fewest
     customers today (per its Weight; a tie goes to the fewest in the last
     7 days). Every active profile gets the same number every day, so
     nothing arrives in a batch, and a profile coming back from a pause
     just rejoins the rotation instead of catching up on the days it
     missed.
4. If the Apps Script doesn't answer within 8 seconds (or answers with an
   error), the page picks by itself from its own list (`FALLBACK`), using
   that phone's memory, and reports the pick back (`action=fallback`, sent
   with `navigator.sendBeacon` so it survives the page leaving). The click
   is logged as "page backup pick (why)" and goes into the customer's
   history. If the script's own pick finished late and chose another
   profile, the backup's replaces it, since that's where the customer went.
   (Dec 14, 2026: Melinda, customer 18944, got the new link, reviewed Black
   Mountain 11 minutes later, and nothing was logged. Backup picks weren't
   reported then. A plain pick took 2.6 to 3.8 seconds from a server, and
   the "Sent last 7 days" column was written one cell at a time; it's one
   write now.)

**The page sends the customer ID to the Apps Script as `cid`, never `c`.**
Apps Script reserves `c` (and `sid`) and answers any value but `1` with a 400
"Sorry, unable to open the file" before the script runs, so nothing shows in
Executions. Found Dec 17, 2026: from Dec 14 to 17 every real customer's click
failed that way. The page's backup pick still sent them to Google (reviews kept
landing on the rotation profiles), but nothing reached the Log, and our tests
with `c=1` passed. The Briostack links keep `?c=` for the page itself.

The customer is the Briostack customer ID from the link (`c`). If the link
has no ID, or the merge field didn't fill in, the page uses an ID it keeps
on that phone or computer, so a customer who always opens the texts on the
same phone still rotates.

## The Sheet ("Review Rotation", office@'s Drive)

| Tab | What's in it |
|---|---|
| **Profiles** | The settings, read on every click: Profile, Place ID, **Status** (`Active` / `Paused`), **Resume on** (a paused profile turns back on by itself that day), **Weight** (1 = an equal share, 0.5 = half a share, 0 = off), Sent last 7 days (filled in by the script) |
| **Customers** | Each customer (`C<Briostack ID>`, or `D<device>`), the profiles they were sent to (newest first) and when |
| **Log** | Every click: time, customer, template, profile, why |

Starting setup (Dec 14, 2026): Arden, Asheville, Black Mountain,
Hendersonville and Morganton are Active with Weight 1. **Waynesville is Paused
with Resume on 2027-01-01** (Daniel: let it cool off, it kept losing
reviews). It rejoins the rotation by itself on Jan 1, 2027, with an equal
share. Asheville, the main profile (954 reviews), gets an equal share
rather than all the initials.

The page's `FALLBACK` list only covers the rare times the script doesn't
answer. It has the same profiles, with Waynesville marked
`from: '2027-01-01'`. Update it when a profile is added or removed for good,
not for a pause.

Review counts per profile are already tracked weekly in the payroll "Google
Reviews (payroll)" sheet, which shows whether each profile is growing
steadily and whether Google is still removing reviews.

## Links for the Briostack notifications

Admin > Notifications > Appointment > each "Review - ..." notification
(trigger Appointment Serviced/Closed). The templates don't all use the same
g.page link (General Pest Regular's text had `g.page/r/CT43PceZFyEmEAE`
on Dec 14, its email `g.page/r/Ceil1DDJVqPxEAE` in July). In the **Text
Message** and in the **Email** body (Raw HTML: search the box for
`g.page`, it's the button's `href`), replace whatever g.page link is
there with:

| ID | Notification | Link |
|---|---|---|
| 10523 | Review - BB Initial | `https://catchypestsolutions.com/review/?s=bb-initial&c=${customerId}` |
| 10524 | Review - BB Regular | `https://catchypestsolutions.com/review/?s=bb-regular&c=${customerId}` |
| 12504 | Review - Catchy Club Initial | `https://catchypestsolutions.com/review/?s=club-initial&c=${customerId}` |
| 12501 | Review - Catchy Club Regular | `https://catchypestsolutions.com/review/?s=club-regular&c=${customerId}` |
| 10527 | Review - Commercial Initial | `https://catchypestsolutions.com/review/?s=commercial-initial&c=${customerId}` |
| 10528 | Review - Commercial Regular | `https://catchypestsolutions.com/review/?s=commercial-regular&c=${customerId}` |
| 10513 | Review - Critter Control Initial | `https://catchypestsolutions.com/review/?s=critter-initial&c=${customerId}` |
| 10514 | Review - Critter Control Regular | `https://catchypestsolutions.com/review/?s=critter-regular&c=${customerId}` |
| 10515 | Review - General Pest Initial | `https://catchypestsolutions.com/review/?s=gp-initial&c=${customerId}` |
| 12028 | Review - General Pest Regular | `https://catchypestsolutions.com/review/?s=gp-regular&c=${customerId}` |
| 12500 | Review - Inspection / Consultation | `https://catchypestsolutions.com/review/?s=inspection&c=${customerId}` |
| 12505 | Review - One Time Service | `https://catchypestsolutions.com/review/?s=one-time&c=${customerId}` |
| 10532 | Review - Termite Initial | `https://catchypestsolutions.com/review/?s=termite-initial&c=${customerId}` |
| 10533 | Review - Termite Regular | `https://catchypestsolutions.com/review/?s=termite-regular&c=${customerId}` |
| 10511 | Review WDIR - Initial | `https://catchypestsolutions.com/review/?s=wdir&c=${customerId}` |

**`?s=` is also WordPress's search.** On `/review/` the page only shows
when its own text contains the `s=` value; anything else gets "Page not
found" (found Dec 14, 2026: `s=test` worked, `s=gp-regular` didn't). The
page lists every template code in its top comment for that reason, and a
test checks that every code in this table is listed. A new template code
must be added to that list (and the page re-pasted) before it's used.

`${customerId}` is Briostack's customer ID token (in the Replaceable
Tokens list, confirmed by Daniel Dec 14, 2026). After the first sends, the
Communications tab (or `GET customers/{id}/communications/{communicationId}`)
shows the link with the number filled in. Only the links change: the
wording (including the lunch/tip line) and the email footer (1854
Hendersonville Rd is the mailing PO box) stay as they are.

## Setup

1. **Sheet + Apps Script** (signed in as office@): new Google Sheet
   "Review Rotation", Extensions > Apps Script, paste `relay/Code.gs`, run
   `setup` once and allow access (creates the three tabs, Waynesville
   paused). Deploy > New deployment > Web app, execute as **Me**, access
   **Anyone**. Copy the `/exec` URL. No Script Properties needed.
2. **WordPress**: new page, slug `review`, one Custom HTML block with
   `wordpress/review-page.html` (its `APPS_SCRIPT_URL` is the live `/exec`
   URL; change it only after a brand-new deployment). The script must not
   contain an `&`: WordPress turns it into `&#038;` and the script dies.
   Keep it out of menus and search (noindex).
3. **Test**: open `catchypestsolutions.com/review/?s=test&c=1` on a phone.
   It should open a Google review box, and the Log tab should show the
   row. Open it again: same profile ("same visit"). Clear the rows for
   `C1` afterwards.
4. **Briostack**: change the link in all 15 review notifications (table
   above), text and email.

Test: `npm test` (`review-rotation/test/reviewRotation.test.js`).
