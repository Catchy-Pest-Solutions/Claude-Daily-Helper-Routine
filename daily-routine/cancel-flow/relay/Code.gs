/**
 * Cancel form back end (Google Apps Script web app, bound to the
 * "Cancel Form" Google Sheet, deployed as office@ / "Anyone").
 *
 * Three jobs:
 *  1. Briostack webhook (POST ?key=RELAY_SECRET): every task create/change
 *     comes here. Looks the task up and forwards only open tasks in the
 *     Cancel Request group OR assigned to Claude AI to the routine
 *     ({ event: "cancel_task", taskId, partyId }).
 *  2. The page asks for its data (GET ?t=TOKEN): reads the link's record
 *     from the Drive folder "AI Cancel Form Links" (the routine writes it)
 *     and returns what the page shows. Never the office-only fields.
 *  3. The page submits the finished form (POST ?action=submit, text/plain
 *     JSON): checks the token, logs a row in the Sheet, marks that service
 *     done, and forwards { event: "cancel_form_submitted", token, answers }
 *     to the routine.
 *
 * Script Properties (Project Settings > Script Properties):
 *   RELAY_SECRET        must match the ?key= on the Briostack webhook URL
 *   ROUTINE_URL         the routine's Fire URL (.../routines/trig_.../fire)
 *   ROUTINE_TOKEN       the routine's API token
 *   BRIOSTACK_API_KEY   read-only use: GET tasks/{id} to filter webhooks
 *
 * Briostack always gets a plain 200 "ok". Failed forwards are queued and
 * retried a minute later, up to 5 times (Apps Script > Executions logs it).
 */

var FOLDER = 'AI Cancel Form Links';
var BRIOSTACK = 'https://catchypestsolutions.briostack.io/rest/v1/';
var CANCEL_GROUP_ID = '19996';
var CLAUDE_EMPLOYEE_ID = '19995';
var OPEN = 'ORDER_REQMNT_CREATED';
var DEDUPE_SECONDS = 6 * 60 * 60;
var SUBMIT_GRACE_MS = 2 * 60 * 60 * 1000; // someone mid-form when the link expires can still finish
var MAX_TEXT = 65000;
var MAX_ATTEMPTS = 5;
var TOKEN_RE = /^[A-Za-z0-9_-]{12,64}$/;

// ---------- entry points ----------

function doGet(e) {
  var t = (e && e.parameter && e.parameter.t) || '';
  if (!t) return text_(health_());
  return json_(pageData_(t));
}

function doPost(e) {
  var params = (e && e.parameter) || {};
  var body = (e && e.postData && e.postData.contents) || '';
  if (params.action === 'submit') return json_(submit_(body));
  var secret = PropertiesService.getScriptProperties().getProperty('RELAY_SECRET');
  if (!secret || params.key !== secret) {
    console.warn('Ignored a request with a missing or wrong key.');
    return text_('ok');
  }
  try {
    webhook_(body);
  } catch (err) {
    console.error('Webhook error: ' + err + ' body: ' + body.slice(0, 300));
  }
  return text_('ok');
}

// ---------- 1. Briostack webhook ----------

function webhook_(body) {
  var taskId = taskId_(body);
  if (!taskId) {
    console.log('No task ID in this delivery: ' + body.slice(0, 300));
    return;
  }
  var task = briostackGet_('tasks/' + taskId);
  if (!task) return console.log('Task ' + taskId + ' not found.');
  var group = String(task.groupId || '') === CANCEL_GROUP_ID;
  var claude = String(task.employeeId || '') === CLAUDE_EMPLOYEE_ID;
  if (task.statusId !== OPEN || (!group && !claude)) return; // not ours: most deliveries end here
  var partyId = String(task.partyId || '');
  var key = 'task:' + taskId + ':' + partyId;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var cache = CacheService.getScriptCache();
    if (cache.get(key)) return console.log('Task ' + taskId + ' already forwarded.');
    cache.put(key, '1', DEDUPE_SECONDS);
  } finally {
    lock.releaseLock();
  }
  send_(JSON.stringify({ event: 'cancel_task', taskId: String(taskId), partyId: partyId || null }), key);
}

function taskId_(body) {
  var m = /"task_?id"\s*:\s*"?(\d+)/i.exec(body) || /\/tasks\/(\d+)/.exec(body) || /"(?:entity_?id|id)"\s*:\s*"?(\d+)/i.exec(body);
  return m ? m[1] : null;
}

function briostackGet_(path) {
  var key = PropertiesService.getScriptProperties().getProperty('BRIOSTACK_API_KEY');
  if (!key) throw new Error('BRIOSTACK_API_KEY is not set');
  var res = UrlFetchApp.fetch(BRIOSTACK + path, { headers: { 'X-Api-Key': key, Accept: 'application/json' }, muteHttpExceptions: true });
  if (res.getResponseCode() === 404) return null;
  if (res.getResponseCode() !== 200) throw new Error('Briostack ' + path + ' -> ' + res.getResponseCode());
  return JSON.parse(res.getContentText());
}

// ---------- 2. page data ----------

function record_(token) {
  if (!TOKEN_RE.test(token)) return null;
  var folders = DriveApp.getFoldersByName(FOLDER);
  if (!folders.hasNext()) return null;
  var files = folders.next().getFilesByName(token + '.json');
  if (!files.hasNext()) return null;
  return JSON.parse(files.next().getBlob().getDataAsString());
}

function doneServices_(token) {
  var all = PropertiesService.getScriptProperties().getProperties();
  var prefix = 'DONE_' + token + '_';
  return Object.keys(all).filter(function (k) { return k.indexOf(prefix) === 0; }).map(function (k) { return k.slice(prefix.length); });
}

function pageData_(token) {
  var rec = record_(token);
  if (!rec) return { ok: false, error: 'not_found' };
  var done = doneServices_(token);
  var left = rec.page.plans.filter(function (p) { return done.indexOf(String(p.serviceId)) < 0; });
  if (!left.length) return { ok: false, error: 'used' };
  if (Date.now() > Date.parse(rec.expiresAt)) return { ok: false, error: 'expired' };
  var p = rec.page;
  return { ok: true, firstName: p.firstName, since: p.since, visits: p.visits, plans: left, holidays: p.holidays, done: done, testMode: !!rec.testMode, expiresAt: rec.expiresAt };
}

// ---------- 3. submit ----------

function submit_(body) {
  var data;
  try {
    data = JSON.parse(body);
  } catch (err) {
    return { ok: false, error: 'bad_request' };
  }
  var token = String(data.token || '');
  var serviceId = String((data.answers && data.answers.serviceId) || '');
  var rec = record_(token);
  if (!rec) return { ok: false, error: 'not_found' };
  if (Date.now() > Date.parse(rec.expiresAt) + SUBMIT_GRACE_MS) return { ok: false, error: 'expired' };
  var plan = rec.page.plans.filter(function (p) { return String(p.serviceId) === serviceId; })[0];
  if (!plan) return { ok: false, error: 'bad_service' };
  var props = PropertiesService.getScriptProperties();
  var doneKey = 'DONE_' + token + '_' + serviceId;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (props.getProperty(doneKey)) return { ok: true, already: true };
    props.setProperty(doneKey, new Date().toISOString());
  } finally {
    lock.releaseLock();
  }
  var answers = data.answers || {};
  answers.token = token;
  logRow_(rec, plan, answers);
  var text = JSON.stringify({ event: 'cancel_form_submitted', token: token, answers: answers });
  send_(text, null);
  return { ok: true };
}

function logRow_(rec, plan, a) {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) return;
    var sheet = ss.getSheetByName('Submissions') || ss.insertSheet('Submissions');
    if (sheet.getLastRow() === 0) sheet.appendRow(['Time', 'Customer ID', 'First name', 'Plan', 'Reason', 'Asked again', 'Offers', 'Accepted', 'Feedback', 'Details', 'Task', 'Test']);
    sheet.appendRow([new Date(), rec.customerId, rec.page.firstName || '', plan.name, a.reason || '', a.probe || '', (a.offers || []).join(', '), a.accepted || 'CANCEL', a.feedback || '', JSON.stringify(a.details || {}), rec.taskId, rec.testMode ? 'yes' : '']);
  } catch (err) {
    console.error('Sheet log failed: ' + err);
  }
}

// ---------- forwarding to the routine ----------

// dedupeKey: cleared if the forward never gets through, so Briostack's next delivery can.
function send_(text, dedupeKey) {
  var result = forward_(text);
  if (result.ok) return console.log('Forwarded: ' + result.detail + ' ' + text.slice(0, 120));
  console.error('Forward failed: ' + result.detail);
  if (result.retry) queue_(text, dedupeKey, 1);
  else if (dedupeKey) CacheService.getScriptCache().remove(dedupeKey);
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
      headers: {
        Authorization: 'Bearer ' + token,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'experimental-cc-routine-2026-04-01',
      },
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

function queue_(text, dedupeKey, attempt) {
  PropertiesService.getScriptProperties().setProperty('QUEUED_' + Date.now() + '_' + Math.floor(Math.random() * 1e6), JSON.stringify({ text: text, key: dedupeKey, attempt: attempt }));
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
      else if (result.retry && item.attempt < MAX_ATTEMPTS) {
        console.error('Retry ' + item.attempt + ' failed: ' + result.detail);
        queue_(item.text, item.key, item.attempt + 1);
      } else {
        console.error('Giving up after ' + item.attempt + ' attempts: ' + result.detail + ' ' + item.text.slice(0, 300));
        if (item.key) CacheService.getScriptCache().remove(item.key);
      }
    });
  } finally {
    lock.releaseLock();
  }
}

// ---------- helpers ----------

function health_() {
  var p = PropertiesService.getScriptProperties();
  var missing = ['RELAY_SECRET', 'ROUTINE_URL', 'ROUTINE_TOKEN', 'BRIOSTACK_API_KEY'].filter(function (k) { return !p.getProperty(k); });
  var folder = DriveApp.getFoldersByName(FOLDER).hasNext() ? 'found' : 'not created yet (the routine makes it on the first link)';
  return (missing.length ? 'Cancel form is up. Missing Script Properties: ' + missing.join(', ') : 'Cancel form is up and configured.') + ' Drive folder: ' + folder + '.';
}

// Run once from the editor to grant Drive, Sheets and fetch access.
function authorize() {
  console.log(health_());
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function text_(s) {
  return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.TEXT);
}
