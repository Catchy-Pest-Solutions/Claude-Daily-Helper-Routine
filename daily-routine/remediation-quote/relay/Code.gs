/**
 * Remediation quote app back end (Google Apps Script web app, deployed as
 * office@ / Execute as: Me / Who has access: Anyone).
 *
 * The rep page (wordpress/quote-page.dist.html) POSTs text/plain JSON
 * { action, key, ... } here. key is the rep's own secret (rep-links.json in Drive) and
 * decides who they are. Actions:
 *   init      the rep, their open Inspection & Quote visits, their sent quotes
 *   customer  name, address, active plans, open 12509 service, 90-day credit
 *   upload    one photo, the voice memo or the customer's signature -> Drive "Remediation Quotes/<draftId>/"
 *   submit    saves submission.json there and fires the routine
 *             { event: "remediation_quote", draftId, submissionFileId, rep }
 *   sold      fires the routine { event: "remediation_quote_sold", quoteId,
 *             option, plan, rep } (the routine writes Briostack)
 *
 * Drive: files are written with the routine's own Google OAuth client (the
 * office@ refresh token), not DriveApp, because that client can only see
 * files it created itself (drive.file scope). The routine writes each sent
 * quote's record into the same folder with appProperties kind=record,
 * rep, name, sent, essential, complete, status; init lists those.
 *
 * Rep links: each rep's secret key lives in Drive, "Remediation Quotes/
 * rep-links.json" ({"joey": "<key>", ...}), so the daily route DM can put
 * the link in their Slack. authorize (run once) makes a key for every rep
 * in REPS that has none and logs each rep's link; showRepLinks logs them
 * again. To cut a link off, delete that rep's line in the file (as office@)
 * and run authorize for a new one.
 *
 * Script Properties (Project Settings > Script Properties):
 *   BRIOSTACK_API_KEY     read-only use here (appointments, customers, invoices)
 *   GOOGLE_CLIENT_ID      the routine's office@ OAuth client (GMAIL_CLIENT_ID)
 *   GOOGLE_CLIENT_SECRET  (GMAIL_CLIENT_SECRET)
 *   GOOGLE_REFRESH_TOKEN  (GMAIL_REFRESH_TOKEN)
 *   ROUTINE_URL           the remediation quote routine's Fire URL
 *   ROUTINE_TOKEN         its API token
 *   TEST_MODE             "false" once live (shows the TEST banner until then)
 *
 * Failed routine fires are queued and retried a minute later, up to 5 times.
 */

var BRIOSTACK = 'https://catchypestsolutions.briostack.io/rest/v1/';
var DRIVE = 'https://www.googleapis.com/drive/v3/';
var UPLOAD = 'https://www.googleapis.com/upload/drive/v3/';
var FOLDER = 'Remediation Quotes';
var CATEGORY_ID = '12509';
var INSPECTION_TYPE_ID = '13028';
var CREDIT_DAYS = 90;
var STOP_DAYS_BACK = 14;
var STOP_DAYS_AHEAD = 14;
var NOT_PLANS = ['quote -', 'leads marketing', 'one time', 'remediation'];
var PLAN_SHORT = { signature: 'Signature Pest', critter: 'Critter Control', termite: 'TermiteShield' };
var MAX_UPLOAD_CHARS = 14 * 1024 * 1024; // base64, about 10 MB
var MAX_TEXT = 65000;
var MAX_ATTEMPTS = 5;
var ID_RE = /^[a-z0-9]{12,40}$/;
var QUOTE_RE = /^RQ-[A-Za-z0-9-]{4,40}$/;
var TZ = 'America/New_York';
var PAGE_URL = 'https://catchypestsolutions.com/rep-quote/';
var LINKS_FILE = 'rep-links.json';

// Keep in step with config.json "reps" (a test checks).
var REPS = {
  // Who quotes what (Daniel, Dec 18): encapsulation Steve H and Sidney M;
  // exclusion and bats Joey J and Aaron W.
  joey: { id: 'joey', name: 'Joey J', first: 'Joey', employeeId: '19570', scopes: ['exclusion', 'bat', 'attic'] },
  steve: { id: 'steve', name: 'Steve H', first: 'Steve', employeeId: '17047', scopes: ['encapsulation', 'attic'] },
  aaron: { id: 'aaron', name: 'Aaron W', first: 'Aaron', employeeId: '15783', scopes: ['exclusion', 'bat', 'attic'] },
  sidney: { id: 'sidney', name: 'Sidney M', first: 'Sidney', employeeId: '15724', scopes: ['encapsulation'] },
  daniel: { id: 'daniel', name: 'Daniel W', first: 'Daniel', employeeId: '12883', scopes: ['encapsulation', 'exclusion', 'bat', 'attic'], seesAllStops: true },
};

// ---------- entry points ----------

function doGet() {
  return text_(health_());
}

function doPost(e) {
  var body = (e && e.postData && e.postData.contents) || '';
  var req;
  try {
    req = JSON.parse(body);
  } catch (err) {
    return json_({ ok: false, error: 'bad request' });
  }
  var rep = repFor_(req.key);
  if (!rep) return json_({ ok: false, error: 'unknown link' });
  try {
    switch (req.action) {
      case 'init': return json_(init_(rep));
      case 'customer': return json_(customer_(rep, String(req.customerId || '')));
      case 'upload': return json_(upload_(rep, req));
      case 'submit': return json_(submit_(rep, req));
      case 'sold': return json_(sold_(rep, req));
      default: return json_({ ok: false, error: 'unknown action' });
    }
  } catch (err) {
    console.error(req.action + ' for ' + rep.id + ' failed: ' + err + (err.stack ? ' ' + err.stack : ''));
    return json_({ ok: false, error: String(err.message || err).slice(0, 200) });
  }
}

function repFor_(key) {
  if (!key || String(key).length < 16) return null;
  var links = repLinks_();
  var id = Object.keys(links).filter(function (r) { return links[r] === String(key); })[0];
  return id ? REPS[id] || null : null;
}

// { repId: key } from Drive (cached 10 minutes).
function repLinks_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('rep_links');
  if (hit) return JSON.parse(hit);
  var file = linksFile_();
  var links = file ? JSON.parse(driveText_(file.id) || '{}') : {};
  cache.put('rep_links', JSON.stringify(links), 600);
  return links;
}

function linksFile_() {
  var q = "name='" + LINKS_FILE + "' and '" + rootFolder_() + "' in parents and trashed=false";
  return (drive_('get', 'files?fields=files(id)&q=' + encodeURIComponent(q)).files || [])[0] || null;
}

function driveText_(id) {
  var res = UrlFetchApp.fetch(DRIVE + 'files/' + id + '?alt=media', { headers: { Authorization: 'Bearer ' + accessToken_() }, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('Drive read ' + id + ' -> ' + res.getResponseCode());
  return res.getContentText();
}

// Makes a key for every rep without one; returns { repId: key }.
function ensureRepLinks_() {
  var file = linksFile_();
  var links = file ? JSON.parse(driveText_(file.id) || '{}') : {};
  var added = false;
  Object.keys(REPS).forEach(function (id) {
    if (links[id]) return;
    links[id] = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
    added = true;
  });
  if (added || !file) {
    var bytes = Utilities.newBlob(JSON.stringify(links, null, 1)).getBytes();
    if (file) {
      UrlFetchApp.fetch(UPLOAD + 'files/' + file.id + '?uploadType=media', { method: 'patch', contentType: 'application/json', payload: bytes, headers: { Authorization: 'Bearer ' + accessToken_() } });
    } else {
      driveUpload_(LINKS_FILE, 'application/json', bytes, rootFolder_());
    }
  }
  CacheService.getScriptCache().remove('rep_links');
  return links;
}

// ---------- init ----------

function init_(rep) {
  return { ok: true, rep: rep, stops: stops_(rep), quotes: quotes_(rep), testMode: testMode_() };
}

function stops_(rep) {
  var from = ymd_(addDays_(new Date(), -STOP_DAYS_BACK));
  var thru = ymd_(addDays_(new Date(), STOP_DAYS_AHEAD));
  var expr = 'appointmentTypeId="' + INSPECTION_TYPE_ID + '" and statusId="SVC_TICK_ACTIVE" and appointmentDate>="' + from + '" and appointmentDate<="' + thru + '"';
  var list = briostackGet_('appointments?limit=100&sort-by=appointmentDate&filter=' + encodeURIComponent(expr)) || [];
  return list
    .filter(function (a) {
      var tech = String(a.primaryTechnicianId || '');
      return rep.seesAllStops || tech === rep.employeeId || !tech;
    })
    .map(function (a) {
      var s = a.serviceAddress || {};
      var tech = a.primaryTechnicianId ? [a.primaryTechnicianFirstName, a.primaryTechnicianLastName].join(' ').trim() : 'Unassigned';
      return {
        appointmentId: String(a.appointmentId),
        serviceId: String(a.serviceId || ''),
        customerId: String(a.customerId),
        name: [a.customerFirstName, a.customerLastName].filter(Boolean).join(' '),
        address: [s.address, s.city].filter(Boolean).join(', '),
        date: a.appointmentDate,
        tech: tech,
      };
    });
}

function quotes_(rep) {
  var q = "appProperties has { key='kind' and value='record' } and trashed=false";
  if (!rep.seesAllStops) q += " and appProperties has { key='rep' and value='" + rep.id + "' }";
  var res = drive_('get', 'files?pageSize=30&orderBy=createdTime desc&fields=files(id,name,appProperties)&q=' + encodeURIComponent(q));
  return (res.files || []).map(function (f) {
    var p = f.appProperties || {};
    var plans = String(p.plans || '').split(',').filter(Boolean).map(function (x) {
      var kv = x.split(':');
      return { key: kv[0], short: PLAN_SHORT[kv[0]] || kv[0], initial: Number(kv[1] || 0) };
    });
    return { quoteId: p.quoteId || f.name.replace(/\.json$/, ''), name: p.name || '', sentDate: p.sent || '', essential: Number(p.essential || 0), complete: Number(p.complete || 0), status: p.status || 'sent', rep: p.rep || '', plans: plans };
  });
}

// ---------- customer ----------

function customer_(rep, customerId) {
  if (!/^\d{1,9}$/.test(customerId)) return { ok: false, error: 'enter a customer ID (numbers only)' };
  var c = briostackGet_('customers/' + customerId);
  if (!c) return { ok: false, error: 'no customer ' + customerId };
  var services = briostackGet_('customers/' + customerId + '/services') || [];
  var plans = services
    .filter(function (s) {
      var name = String(s.serviceCategoryName || '').toLowerCase();
      return s.statusId === 'CSC_ACTIVE' && !NOT_PLANS.some(function (n) { return name.indexOf(n) >= 0; });
    })
    .map(function (s) { return s.serviceCategoryName; });
  var open = services.filter(function (s) {
    return String(s.serviceCategoryId) === CATEGORY_ID && ['CSC_ACTIVE', 'CSC_PENDING'].indexOf(s.statusId) >= 0;
  })[0];
  var a = c.primaryAddress || {};
  var first = String(c.firstName || '').trim();
  return {
    ok: true,
    customer: {
      customerId: customerId,
      name: [first, c.lastName].filter(Boolean).join(' '),
      first: first || String(c.lastName || ''),
      address: [a.address, a.city, a.stateOrProvince].filter(Boolean).join(', '),
      plans: plans,
      serviceId: open ? String(open.serviceId) : null,
      creditAvailable: credit_(services),
    },
  };
}

// Everything paid in the last 90 days on the customer's other services.
// Invoices can only be filtered by service (a customerId filter hangs).
function credit_(services) {
  var since = Utilities.formatDate(addDays_(new Date(), -CREDIT_DAYS), TZ, "yyyy-MM-dd'T'00:00:00XXX");
  var ids = services
    .filter(function (s) { return String(s.serviceCategoryId) !== CATEGORY_ID; })
    .map(function (s) { return String(s.serviceId); })
    .slice(0, 15);
  if (!ids.length) return 0;
  var key = PropertiesService.getScriptProperties().getProperty('BRIOSTACK_API_KEY');
  var reqs = ids.map(function (id) {
    var expr = 'serviceId="' + id + '" and invoiceDate>="' + since + '"';
    return { url: BRIOSTACK + 'invoices?limit=100&filter=' + encodeURIComponent(expr), headers: { 'X-Api-Key': key, Accept: 'application/json' }, muteHttpExceptions: true };
  });
  var total = 0;
  UrlFetchApp.fetchAll(reqs).forEach(function (res, i) {
    if (res.getResponseCode() !== 200) return console.warn('Invoices for service ' + ids[i] + ' -> ' + res.getResponseCode());
    JSON.parse(res.getContentText()).forEach(function (inv) { total += Number(inv.paidAmount || 0); });
  });
  return Math.floor(total);
}

// ---------- uploads ----------

function upload_(rep, req) {
  var draftId = String(req.draftId || '');
  if (!ID_RE.test(draftId)) return { ok: false, error: 'bad draft' };
  var mime = String(req.mime || '');
  if (!/^(image\/jpeg|image\/png|audio\/mp4|audio\/webm|audio\/mpeg)$/.test(mime)) return { ok: false, error: 'only photos, signatures and voice memos' };
  var data = String(req.data || '');
  if (!data || data.length > MAX_UPLOAD_CHARS) return { ok: false, error: 'file too big' };
  var name = String(req.name || 'file').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 60) || 'file';
  var folder = draftFolder_(rep, draftId);
  var bytes = Utilities.base64Decode(data);
  var id = driveUpload_(name, mime, bytes, folder);
  return { ok: true, fileId: id };
}

function rootFolder_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('ROOT_FOLDER_ID');
  if (id) return id;
  var q = "name='" + FOLDER + "' and mimeType='application/vnd.google-apps.folder' and trashed=false";
  var found = drive_('get', 'files?fields=files(id)&q=' + encodeURIComponent(q)).files || [];
  id = found.length ? found[0].id : drive_('post', 'files?fields=id', { name: FOLDER, mimeType: 'application/vnd.google-apps.folder' }).id;
  props.setProperty('ROOT_FOLDER_ID', id);
  return id;
}

// One folder per quote draft. Photos upload several at once, so a lock keeps
// them from each making their own folder.
function draftFolder_(rep, draftId) {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('draft:' + draftId);
  if (hit) {
    var parts = hit.split('|');
    if (parts[1] !== rep.id) throw new Error('this quote belongs to another rep');
    return parts[0];
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    hit = cache.get('draft:' + draftId);
    if (hit) return hit.split('|')[0];
    var root = rootFolder_();
    var q = "name='" + draftId + "' and '" + root + "' in parents and trashed=false";
    var found = drive_('get', 'files?fields=files(id,appProperties)&q=' + encodeURIComponent(q)).files || [];
    var id;
    if (found.length) {
      if ((found[0].appProperties || {}).rep !== rep.id) throw new Error('this quote belongs to another rep');
      id = found[0].id;
    } else {
      id = drive_('post', 'files?fields=id', { name: draftId, mimeType: 'application/vnd.google-apps.folder', parents: [root], appProperties: { kind: 'draft', rep: rep.id } }).id;
    }
    cache.put('draft:' + draftId, id + '|' + rep.id, 6 * 60 * 60);
    return id;
  } finally {
    lock.releaseLock();
  }
}

// ---------- submit and sold ----------

function submit_(rep, req) {
  var draftId = String(req.draftId || '');
  if (!ID_RE.test(draftId)) return { ok: false, error: 'bad draft' };
  var quote = req.quote || {};
  if (!/^\d{1,9}$/.test(String(quote.customerId || ''))) return { ok: false, error: 'no customer' };
  var props = PropertiesService.getScriptProperties();
  var doneKey = 'SUBMITTED_' + draftId;
  var lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    if (props.getProperty(doneKey)) return { ok: true, already: true };
    props.setProperty(doneKey, new Date().toISOString());
  } finally {
    lock.releaseLock();
  }
  try {
    var folder = draftFolder_(rep, draftId);
    quote.rep = rep.id;
    quote.received = new Date().toISOString();
    var fileId = driveUpload_('submission.json', 'application/json', Utilities.newBlob(JSON.stringify(quote, null, 1)).getBytes(), folder);
    send_(JSON.stringify({ event: 'remediation_quote', draftId: draftId, submissionFileId: fileId, folderId: folder, rep: rep.id, customerId: String(quote.customerId) }));
    return { ok: true };
  } catch (err) {
    props.deleteProperty(doneKey); // let the rep try again
    throw err;
  }
}

function sold_(rep, req) {
  var quoteId = String(req.quoteId || '');
  var option = String(req.option || '');
  var plan = String(req.plan || '');
  // Core plans the customer is adding too (Signature, Critter, TermiteShield).
  var plans = (Array.isArray(req.plans) ? req.plans : []).map(String).filter(function (k) { return ['signature', 'critter', 'termite'].indexOf(k) >= 0; });
  if (!QUOTE_RE.test(quoteId)) return { ok: false, error: 'bad quote' };
  if (['essential', 'complete'].indexOf(option) < 0 || ['completion', 'monthly'].indexOf(plan) < 0) return { ok: false, error: 'pick an option and a payment plan' };
  var q = "appProperties has { key='kind' and value='record' } and appProperties has { key='quoteId' and value='" + quoteId + "' } and trashed=false";
  var file = (drive_('get', 'files?fields=files(id,appProperties)&q=' + encodeURIComponent(q)).files || [])[0];
  if (!file) return { ok: false, error: 'quote ' + quoteId + ' not found' };
  var p = file.appProperties || {};
  if (p.rep !== rep.id && !rep.seesAllStops) return { ok: false, error: 'that quote belongs to another rep' };
  if (p.status === 'sold' || p.status === 'selling') return { ok: true, already: true, message: 'Already marked sold.' };
  drive_('patch', 'files/' + file.id + '?fields=id', { appProperties: { status: 'selling' } });
  send_(JSON.stringify({ event: 'remediation_quote_sold', quoteId: quoteId, recordFileId: file.id, option: option, plan: plan, plans: plans, rep: rep.id }));
  return { ok: true, message: 'It goes on their account in a few minutes. The office schedules it once the deposit is in.' };
}

// ---------- Drive (the routine's OAuth client) ----------

function accessToken_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('google_token');
  if (hit) return hit;
  var p = PropertiesService.getScriptProperties();
  var res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post',
    payload: { client_id: p.getProperty('GOOGLE_CLIENT_ID'), client_secret: p.getProperty('GOOGLE_CLIENT_SECRET'), refresh_token: p.getProperty('GOOGLE_REFRESH_TOKEN'), grant_type: 'refresh_token' },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) throw new Error('Google token refresh failed: ' + res.getResponseCode());
  var token = JSON.parse(res.getContentText()).access_token;
  cache.put('google_token', token, 45 * 60);
  return token;
}

function drive_(method, path, body) {
  var opts = { method: method, headers: { Authorization: 'Bearer ' + accessToken_() }, muteHttpExceptions: true };
  if (body) {
    opts.contentType = 'application/json';
    opts.payload = JSON.stringify(body);
  }
  var res = UrlFetchApp.fetch(DRIVE + path, opts);
  var code = res.getResponseCode();
  if (code < 200 || code >= 300) throw new Error('Drive ' + method + ' ' + path.split('?')[0] + ' -> ' + code + ' ' + res.getContentText().slice(0, 200));
  return code === 204 ? {} : JSON.parse(res.getContentText());
}

// Create the file, then send its bytes (two small requests, no multipart).
function driveUpload_(name, mime, bytes, parent) {
  var id = drive_('post', 'files?fields=id', { name: name, mimeType: mime, parents: [parent] }).id;
  var res = UrlFetchApp.fetch(UPLOAD + 'files/' + id + '?uploadType=media', {
    method: 'patch',
    contentType: mime,
    payload: bytes,
    headers: { Authorization: 'Bearer ' + accessToken_() },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) throw new Error('Drive upload ' + name + ' -> ' + res.getResponseCode());
  return id;
}

// ---------- Briostack ----------

function briostackGet_(path) {
  var key = PropertiesService.getScriptProperties().getProperty('BRIOSTACK_API_KEY');
  if (!key) throw new Error('BRIOSTACK_API_KEY is not set');
  var res = UrlFetchApp.fetch(BRIOSTACK + path, { headers: { 'X-Api-Key': key, Accept: 'application/json' }, muteHttpExceptions: true });
  if (res.getResponseCode() === 404) return null;
  if (res.getResponseCode() !== 200) throw new Error('Briostack ' + path.split('?')[0] + ' -> ' + res.getResponseCode());
  return JSON.parse(res.getContentText());
}

// ---------- firing the routine ----------

function send_(text) {
  var result = forward_(text);
  if (result.ok) return console.log('Forwarded: ' + result.detail + ' ' + text.slice(0, 160));
  console.error('Forward failed: ' + result.detail);
  if (result.retry) queue_(text, 1);
  else throw new Error('could not start the quote routine (' + result.detail + ')');
}

function forward_(text) {
  var p = PropertiesService.getScriptProperties();
  var url = p.getProperty('ROUTINE_URL');
  var token = p.getProperty('ROUTINE_TOKEN');
  if (!url || !token) return { ok: false, retry: false, detail: 'ROUTINE_URL or ROUTINE_TOKEN is not set' };
  try {
    var res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + token, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'experimental-cc-routine-2026-04-01' },
      payload: JSON.stringify({ text: text.slice(0, MAX_TEXT) }),
      muteHttpExceptions: true,
      followRedirects: false,
    });
    var code = res.getResponseCode();
    if (code === 200) {
      var session = '';
      try {
        session = JSON.parse(res.getContentText()).claude_code_session_url || '';
      } catch (err) {}
      return { ok: true, detail: session || 'HTTP 200' };
    }
    return { ok: false, retry: code === 429 || code >= 500, detail: 'HTTP ' + code + ' ' + res.getContentText().slice(0, 300) };
  } catch (err) {
    return { ok: false, retry: true, detail: String(err) };
  }
}

function queue_(text, attempt) {
  PropertiesService.getScriptProperties().setProperty('QUEUED_' + Date.now() + '_' + Math.floor(Math.random() * 1e6), JSON.stringify({ text: text, attempt: attempt }));
  ScriptApp.newTrigger('retryQueued').timeBased().after(60 * 1000).create();
}

function retryQueued() {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    ScriptApp.getProjectTriggers().forEach(function (t) {
      if (t.getHandlerFunction() === 'retryQueued') ScriptApp.deleteTrigger(t);
    });
    var p = PropertiesService.getScriptProperties();
    var all = p.getProperties();
    Object.keys(all).forEach(function (k) {
      if (k.indexOf('QUEUED_') !== 0) return;
      p.deleteProperty(k);
      var item = JSON.parse(all[k]);
      var result = forward_(item.text);
      if (result.ok) console.log('Retry ' + item.attempt + ' forwarded: ' + result.detail);
      else if (result.retry && item.attempt < MAX_ATTEMPTS) queue_(item.text, item.attempt + 1);
      else console.error('Giving up after ' + item.attempt + ' attempts: ' + result.detail + ' ' + item.text.slice(0, 300));
    });
  } finally {
    lock.releaseLock();
  }
}

// ---------- helpers ----------

function testMode_() {
  return PropertiesService.getScriptProperties().getProperty('TEST_MODE') !== 'false';
}

function health_() {
  var p = PropertiesService.getScriptProperties();
  var need = ['BRIOSTACK_API_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'ROUTINE_URL', 'ROUTINE_TOKEN'];
  var missing = need.filter(function (k) { return !p.getProperty(k); });
  return (missing.length ? 'Quote app is up. Missing Script Properties: ' + missing.join(', ') + '.' : 'Quote app is up and configured.') + ' Test mode: ' + (testMode_() ? 'on' : 'off') + '.';
}

// Run once from the editor: grants fetch access, checks Drive and Briostack,
// makes the rep links and logs them (they are secrets: share each only with
// its rep).
function authorize() {
  console.log(health_());
  console.log('Drive folder: ' + rootFolder_());
  console.log('Open Inspection & Quote visits: ' + stops_(REPS.daniel).length);
  ensureRepLinks_();
  showRepLinks();
}

function showRepLinks() {
  var links = repLinks_();
  Object.keys(links).forEach(function (id) {
    console.log((REPS[id] ? REPS[id].name : id) + ': ' + PAGE_URL + '?k=' + links[id]);
  });
}

function addDays_(d, n) {
  return new Date(d.getTime() + n * 86400000);
}

function ymd_(d) {
  return Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function text_(s) {
  return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.TEXT);
}
