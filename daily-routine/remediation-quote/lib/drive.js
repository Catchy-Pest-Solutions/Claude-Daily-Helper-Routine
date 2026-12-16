// Drive for the remediation quotes: office@'s folder "Remediation Quotes".
//   <draftId>/           one folder per quote the rep sent from the app
//     photo-*.jpg, voice-memo.m4a, submission.json   (written by relay/Code.gs)
//     quote.pdf                                      (written here)
//   RQ-<customer>-<n>.json   the quote record (written here), with
//     appProperties kind=record, quoteId, rep, name, sent, essential,
//     complete, status. The rep app lists and marks quotes by these.
// Both sides use the same office@ OAuth client (drive.file scope: it only
// sees files it created), so the relay and the routine see the same files.
'use strict';

const google = require('../../lead-followup/lib/google');

const DRIVE = 'https://www.googleapis.com/drive/v3/';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

async function api(method, path, { json, body, headers = {}, raw = false } = {}) {
  const url = path.startsWith('http') ? path : DRIVE + path;
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${await google.accessToken()}`, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: json ? JSON.stringify(json) : body,
  });
  if (!res.ok) throw new Error(`Drive ${method} ${url.split('?')[0]} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
  if (raw) return Buffer.from(await res.arrayBuffer());
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function find(query, fields = 'id,name,mimeType,appProperties,createdTime', pageSize = 100) {
  const r = await api('GET', `files?pageSize=${pageSize}&orderBy=createdTime&fields=files(${fields})&q=${encodeURIComponent(query)}`);
  return r.files || [];
}

async function rootFolder(name) {
  const found = await find(`name='${q(name)}' and mimeType='${FOLDER_MIME}' and trashed=false`, 'id', 2);
  if (found.length) return found[0].id;
  return (await api('POST', 'files?fields=id', { json: { name, mimeType: FOLDER_MIME } })).id;
}

// Files in a folder (the draft's photos, memo and submission).
const listFolder = (folderId) => find(`'${q(folderId)}' in parents and trashed=false`);

const download = (id) => api('GET', `files/${id}?alt=media`, { raw: true });

async function readJson(id) {
  return JSON.parse((await download(id)).toString('utf8'));
}

// Create, then send the bytes: the same two steps the relay uses.
async function upload({ parent, name, mimeType, data, appProperties }) {
  const meta = { name, mimeType, parents: [parent] };
  if (appProperties) meta.appProperties = appProperties;
  const { id } = await api('POST', 'files?fields=id', { json: meta });
  await api('PATCH', `${UPLOAD}files/${id}?uploadType=media`, { body: data, headers: { 'Content-Type': mimeType } });
  return id;
}

async function replaceContent(id, mimeType, data) {
  await api('PATCH', `${UPLOAD}files/${id}?uploadType=media`, { body: data, headers: { 'Content-Type': mimeType } });
}

const setAppProperties = (id, appProperties) => api('PATCH', `files/${id}?fields=id`, { json: { appProperties } });

// Anyone with the link can view (the customer's PDF and voice memo).
async function share(id) {
  await api('POST', `files/${id}/permissions`, { json: { role: 'reader', type: 'anyone' } });
  return `https://drive.google.com/file/d/${id}/view`;
}

const trash = (id) => api('PATCH', `files/${id}?fields=id`, { json: { trashed: true } });

// Quote records: newest first.
async function findRecords(filter = {}) {
  const parts = ["appProperties has { key='kind' and value='record' }", 'trashed=false'];
  for (const [k, v] of Object.entries(filter)) parts.push(`appProperties has { key='${q(k)}' and value='${q(v)}' }`);
  const files = await find(parts.join(' and '));
  return files.reverse();
}

async function saveRecord(parent, record, existingId) {
  const appProperties = recordProperties(record);
  const data = Buffer.from(JSON.stringify(record, null, 1));
  if (existingId) {
    await replaceContent(existingId, 'application/json', data);
    await setAppProperties(existingId, appProperties);
    return existingId;
  }
  return upload({ parent, name: `${record.quoteId}.json`, mimeType: 'application/json', data, appProperties });
}

// What the rep app's quote list shows (each value at most 124 bytes).
function recordProperties(r) {
  return {
    kind: 'record',
    quoteId: r.quoteId,
    rep: r.rep.id,
    name: String(r.customer.name || '').slice(0, 60),
    sent: r.sentDate,
    essential: String(r.options.essential.total),
    complete: String(r.options.complete.total),
    status: r.status || 'sent',
    customerId: String(r.customer.customerId),
    draftId: r.draftId,
    // Core plans quoted, "key:initial" (the app's "Customer said yes" offers them).
    plans: (r.core?.plans || []).map((p) => `${p.key}:${p.initial}`).join(','),
  };
}

module.exports = { api, find, rootFolder, listFolder, download, readJson, upload, replaceContent, setAppProperties, share, trash, findRecords, saveRecord, recordProperties };
