/**
 * Google review rotation back end (Google Apps Script web app, bound to the
 * "Review Rotation" Google Sheet, deployed as office@ / "Anyone").
 *
 * Every Briostack "Review - ..." notification links to
 * catchypestsolutions.com/review/?s=<template>&c=<customer ID>. That page
 * asks this script which Google Business Profile to open
 * (GET ?action=pick&cid=..&d=..&s=..) and sends the customer there.
 *
 * The customer ID goes to this script as "cid", never "c": Apps Script
 * reserves "c" (and "sid") and answers any other value of it with a 400
 * "Sorry, unable to open the file" before the script runs (found Dec 17,
 * 2026: every real customer's click failed that way; only c=1, our test
 * customer, got through). The Briostack links keep ?c= for the page.
 *
 * How a profile is picked (Daniel, Dec 14, 2026: a slow, even build on every
 * profile instead of batches that Google flags):
 *  1. Same visit: a customer who was sent somewhere in the last STICKY_DAYS
 *     goes to the same profile again (the text and the email, two services
 *     on one visit, a link opened twice).
 *  2. Otherwise a profile this customer has never been sent to; once
 *     they've had them all, the one they had longest ago. A regular
 *     customer (a visit every 10 weeks) gets each active profile once
 *     before any repeats, since Google counts only one review per person
 *     per profile.
 *  3. Among those, the profile sent the fewest customers today, per its
 *     Weight, so every profile grows a little every day; a tie goes to the
 *     one with the fewest in the last BALANCE_DAYS. Balancing by the day
 *     means a profile coming back from a pause just rejoins the rotation:
 *     it doesn't catch up on the days it missed, which would be a batch.
 * Paused profiles (Profiles tab, Status) get nobody; "Resume on" turns one
 * back on by itself on that date.
 *
 * The customer is the Briostack customer ID (c) when the link carries it,
 * else the phone/computer the link was opened on (d, kept by the page).
 *
 * Tabs: Profiles (the settings), Customers (who was sent where), Log.
 * Run setup() once to create them.
 */

var STICKY_DAYS = 21;
var BALANCE_DAYS = 7;
var KEEP_HISTORY = 12;
var REVIEW_URL = 'https://search.google.com/local/writereview?placeid=';
var TZ = 'America/New_York';

var PROFILES_TAB = 'Profiles';
var CUSTOMERS_TAB = 'Customers';
var LOG_TAB = 'Log';
var PROFILE_HEADERS = ['Profile', 'Place ID', 'Status', 'Resume on', 'Weight', 'Sent last 7 days', 'Notes'];

// The six Business Profiles (place IDs from the Places API, Dec 14, 2026).
var START_PROFILES = [
  ['Arden', 'ChIJ6RhzYyztWYgRhj284RQefhw', 'Active', '', 1, 0, '25 Business Park Cir Unit 25, Arden'],
  ['Asheville', 'ChIJ0ddq3ybmcEIRBxt0WSFQzok', 'Active', '', 1, 0, '1796 Hendersonville Rd H, Asheville (main profile)'],
  ['Black Mountain', 'ChIJW2-eXru8bEkRmL-K5OGauEQ', 'Active', '', 1, 0, '105 W State St Suite 2, Black Mountain'],
  ['Hendersonville', 'ChIJY2qJ9UnDWYgR67cIUDZpqwg', 'Active', '', 1, 0, '1620 Asheville Hwy Ste 212, Hendersonville'],
  ['Morganton', 'ChIJ32QwiY7CYQ8R6KXUMMlWo_E', 'Active', '', 1, 0, '301 W Meeting St Suite F, Morganton'],
  ['Waynesville', 'ChIJ-5DPFHntWYgRPjc9x5kXISY', 'Paused', '2027-01-01', 1, 0, '491 Allens Creek Rd Suite 2, Waynesville. Cooling off until Jan 1, 2027 (Daniel, Dec 14, 2026)'],
];

// ---------- entry points ----------

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action === 'pick') return json_(pick_(p));
  if (p.action === 'fallback') return json_(fallback_(p));
  return text_(health_());
}

// The page's backup report (navigator.sendBeacon posts here; the query
// string carries everything).
function doPost(e) {
  var p = (e && e.parameter) || {};
  if (p.action === 'fallback') return json_(fallback_(p));
  return text_('ok');
}

// Run once from the editor: creates the three tabs (keeps any that exist).
function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var prof = ss.getSheetByName(PROFILES_TAB) || ss.insertSheet(PROFILES_TAB);
  if (prof.getLastRow() === 0) {
    prof.appendRow(PROFILE_HEADERS);
    START_PROFILES.forEach(function (r) { prof.appendRow(r); });
  }
  var cust = ss.getSheetByName(CUSTOMERS_TAB) || ss.insertSheet(CUSTOMERS_TAB);
  if (cust.getLastRow() === 0) cust.appendRow(['Customer', 'Sent to (newest first)', 'Last sent']);
  var log = ss.getSheetByName(LOG_TAB) || ss.insertSheet(LOG_TAB);
  if (log.getLastRow() === 0) log.appendRow(['Time', 'Customer', 'Template', 'Profile', 'Why']);
}

// ---------- picking ----------

function pick_(p) {
  var key = customerKey_(p.cid, p.d);
  var template = String(p.s || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
  var lock = LockService.getScriptLock();
  var locked = lock.tryLock(8000);
  try {
    var today = today_();
    var profiles = readProfiles_(today);
    var active = profiles.filter(function (x) { return x.active; });
    if (!active.length) return { error: 'No active profiles' };
    var cust = key ? findCustomer_(key) : null;
    var counts = recentCounts_(today);
    var choice = choose_(active, cust ? cust.history : [], dayCounts_(today), counts, today, Math.random);
    if (locked) {
      if (!choice.repeat) {
        if (key) saveCustomer_(key, cust, [{ name: choice.name, date: today }].concat(cust ? cust.history : []), today);
        counts = bumpCount_(today, choice.name);
        writeSentColumn_(profiles, counts);
      }
      sheet_(LOG_TAB).appendRow([new Date(), key || '(unknown)', template, choice.name, choice.why]);
    }
    var prof = active.filter(function (x) { return x.name === choice.name; })[0];
    return { profile: choice.name, url: REVIEW_URL + prof.placeId };
  } catch (err) {
    console.error('pick failed: ' + err);
    return { error: 'pick failed' };
  } finally {
    if (locked) lock.releaseLock();
  }
}

// The page didn't get an answer in time (or got an error) and sent the
// customer to a profile from its own list (p = profile name, w = why).
// Records that click like a pick, so every click is in the Log and the
// customer's history. If this script's own pick for the same customer today
// finished late and chose a different profile, the backup's profile replaces
// it (that's where the customer actually went).
function fallback_(p) {
  var key = customerKey_(p.cid, p.d);
  var template = String(p.s || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
  var why = String(p.w || '').toLowerCase().replace(/[^a-z0-9 :._-]/g, '').slice(0, 60) || 'unknown';
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { error: 'busy' };
  try {
    var today = today_();
    var profiles = readProfiles_(today);
    var prof = profiles.filter(function (x) { return x.name === p.p; })[0];
    if (!prof) return { error: 'unknown profile' };
    var note = 'page backup pick (' + why + ')';
    if (key) {
      var cust = findCustomer_(key);
      var hist = cust ? cust.history : [];
      if (hist[0] && hist[0].date === today) {
        if (hist[0].name !== prof.name) {
          bumpCount_(today, hist[0].name, -1);
          note += ', replaces ' + hist[0].name;
          hist = [{ name: prof.name, date: today }].concat(hist.slice(1));
          saveCustomer_(key, cust, hist, today);
          writeSentColumn_(profiles, bumpCount_(today, prof.name, 1));
        } else {
          note += ', same as this script picked';
        }
      } else {
        saveCustomer_(key, cust, [{ name: prof.name, date: today }].concat(hist), today);
        writeSentColumn_(profiles, bumpCount_(today, prof.name, 1));
      }
    } else {
      writeSentColumn_(profiles, bumpCount_(today, prof.name, 1));
    }
    sheet_(LOG_TAB).appendRow([new Date(), key || '(unknown)', template, prof.name, note]);
    return { ok: true };
  } catch (err) {
    console.error('fallback failed: ' + err);
    return { error: 'fallback failed' };
  } finally {
    lock.releaseLock();
  }
}

// Pure: which profile this customer goes to.
// active: [{name, weight}]; history: [{name, date}] newest first;
// todayCounts / weekCounts: {name: customers sent today / in the last
// BALANCE_DAYS}; today 'YYYY-MM-DD'.
function choose_(active, history, todayCounts, weekCounts, today, rand) {
  var names = active.map(function (a) { return a.name; });
  var last = history[0];
  if (last && daysBetween_(last.date, today) < STICKY_DAYS && names.indexOf(last.name) >= 0) {
    return { name: last.name, why: 'same visit (sent ' + last.date + ')', repeat: true };
  }
  var used = history.map(function (h) { return h.name; });
  var candidates = active.filter(function (a) { return used.indexOf(a.name) < 0; });
  var why = 'new to this customer';
  if (!candidates.length) {
    // Had them all: skip the (n - 1) most recent distinct ones.
    var recent = [];
    used.forEach(function (n) {
      if (names.indexOf(n) >= 0 && recent.indexOf(n) < 0 && recent.length < names.length - 1) recent.push(n);
    });
    candidates = active.filter(function (a) { return recent.indexOf(a.name) < 0; });
    why = 'longest since this customer had it';
  }
  var best = null;
  candidates.forEach(function (a) {
    var w = a.weight > 0 ? a.weight : 1;
    var c = { name: a.name, day: (todayCounts[a.name] || 0) / w, week: (weekCounts[a.name] || 0) / w, tie: rand() };
    if (!best || c.day < best.day || (c.day === best.day && (c.week < best.week || (c.week === best.week && c.tie < best.tie)))) best = c;
  });
  return { name: best.name, why: why + ', fewest today', repeat: false };
}

// ---------- the Sheet ----------

function readProfiles_(today) {
  var rows = sheet_(PROFILES_TAB).getDataRange().getValues().slice(1);
  var out = [];
  rows.forEach(function (r, i) {
    var name = String(r[0] || '').trim();
    var placeId = String(r[1] || '').trim();
    if (!name || !placeId) return;
    var status = String(r[2] || '').trim().toLowerCase();
    var resume = dateText_(r[3]);
    var weight = Number(r[4]);
    if (!(weight >= 0) || r[4] === '' || r[4] === null) weight = 1;
    var active = (status === 'active' || (resume && resume <= today)) && weight > 0;
    out.push({ name: name, placeId: placeId, weight: weight, active: active, row: i + 2 });
  });
  return out;
}

function findCustomer_(key) {
  var sh = sheet_(CUSTOMERS_TAB);
  var cell = sh.getRange('A:A').createTextFinder(key).matchEntireCell(true).findNext();
  if (!cell) return null;
  var row = cell.getRow();
  return { row: row, history: parseHistory_(sh.getRange(row, 2).getValue()) };
}

function saveCustomer_(key, cust, history, today) {
  var sh = sheet_(CUSTOMERS_TAB);
  var row = [key, formatHistory_(history.slice(0, KEEP_HISTORY)), today];
  if (cust) sh.getRange(cust.row, 1, 1, 3).setValues([row]);
  else sh.appendRow(row);
}

// One write for the whole "Sent last 7 days" column (one cell at a time
// made every click seconds slower).
function writeSentColumn_(profiles, counts) {
  if (!profiles.length) return;
  var sh = sheet_(PROFILES_TAB);
  var last = Math.max.apply(null, profiles.map(function (x) { return x.row; }));
  var range = sh.getRange(2, 6, last - 1, 1);
  var vals = range.getValues();
  profiles.forEach(function (x) { vals[x.row - 2][0] = counts[x.name] || 0; });
  range.setValues(vals);
}

function sheet_(name) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error('Missing tab "' + name + '": run setup()');
  return sh;
}

// ---------- counts (Script Properties, last BALANCE_DAYS days) ----------

function recentCounts_(today) {
  var byDay = JSON.parse(PropertiesService.getScriptProperties().getProperty('counts') || '{}');
  var out = {};
  Object.keys(byDay).forEach(function (day) {
    if (daysBetween_(day, today) >= BALANCE_DAYS) return;
    Object.keys(byDay[day]).forEach(function (n) { out[n] = (out[n] || 0) + byDay[day][n]; });
  });
  return out;
}

function dayCounts_(today) {
  var byDay = JSON.parse(PropertiesService.getScriptProperties().getProperty('counts') || '{}');
  return byDay[today] || {};
}

function bumpCount_(today, name, delta) {
  var props = PropertiesService.getScriptProperties();
  var byDay = JSON.parse(props.getProperty('counts') || '{}');
  Object.keys(byDay).forEach(function (day) { if (daysBetween_(day, today) >= BALANCE_DAYS) delete byDay[day]; });
  byDay[today] = byDay[today] || {};
  byDay[today][name] = Math.max(0, (byDay[today][name] || 0) + (delta === undefined ? 1 : delta));
  props.setProperty('counts', JSON.stringify(byDay));
  return recentCounts_(today);
}

// ---------- helpers ----------

// Briostack customer ID (cid) when the link has one, else the page's device ID.
// An unfilled merge field ("${customerId}") isn't digits, so it's ignored.
function customerKey_(c, d) {
  c = String(c || '').trim();
  if (/^\d{1,12}$/.test(c)) return 'C' + c;
  d = String(d || '').trim();
  if (/^[A-Za-z0-9]{10,40}$/.test(d)) return 'D' + d;
  return '';
}

// "Arden 2026-12-14; Black Mountain 2026-10-05" <-> [{name, date}]
function parseHistory_(s) {
  return String(s || '').split(';').map(function (part) {
    var m = part.trim().match(/^(.+?)\s+(\d{4}-\d{2}-\d{2})$/);
    return m ? { name: m[1], date: m[2] } : null;
  }).filter(function (x) { return x; });
}

function formatHistory_(list) {
  return list.map(function (h) { return h.name + ' ' + h.date; }).join('; ');
}

function today_() {
  return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
}

function dateText_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  var m = String(v || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
  m = String(v || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return m[3] + '-' + ('0' + m[1]).slice(-2) + '-' + ('0' + m[2]).slice(-2);
  return '';
}

function daysBetween_(a, b) {
  var t = function (s) { var p = s.split('-'); return Date.UTC(+p[0], +p[1] - 1, +p[2]); };
  return Math.round((t(b) - t(a)) / 86400000);
}

function health_() {
  try {
    var names = readProfiles_(today_()).filter(function (x) { return x.active; }).map(function (x) { return x.name; });
    return 'Review rotation is running. Active profiles: ' + (names.join(', ') || 'none');
  } catch (err) {
    return 'Review rotation: ' + err;
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function text_(s) {
  return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.TEXT);
}
