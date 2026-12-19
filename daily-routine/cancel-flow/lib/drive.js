// The link records: one private JSON file per token in office@'s Drive
// folder "AI Cancel Form Links". The routine writes them (drive.file scope:
// it only sees files it created) and the Apps Script web app, running as
// office@, reads them for the page. Cloud sessions can't reach
// script.google.com, but they can reach www.googleapis.com.
const google = require('../../lead-followup/lib/google');

const FOLDER_MIME = 'application/vnd.google-apps.folder';

async function api(method, url, { json, body, headers = {} } = {}) {
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${await google.accessToken()}`, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: json ? JSON.stringify(json) : body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Drive ${method} ${url.split('?')[0]} -> ${res.status} ${text.slice(0, 160)}`);
  return text ? JSON.parse(text) : null;
}

const q = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

async function findOne(query) {
  const r = await api('GET', `https://www.googleapis.com/drive/v3/files?fields=files(id,name)&pageSize=2&q=${encodeURIComponent(query)}`);
  return r.files?.[0] || null;
}

async function folderId(name) {
  const found = await findOne(`name='${q(name)}' and mimeType='${FOLDER_MIME}' and trashed=false`);
  if (found) return found.id;
  return (await api('POST', 'https://www.googleapis.com/drive/v3/files?fields=id', { json: { name, mimeType: FOLDER_MIME } })).id;
}

async function saveRecord(folderName, token, record) {
  const parent = await folderId(folderName);
  return google.uploadPrivate({ folderId: parent, name: `${token}.json`, mimeType: 'application/json', data: Buffer.from(JSON.stringify(record, null, 1)) });
}

async function loadRecord(folderName, token) {
  if (!/^[A-Za-z0-9_-]{12,64}$/.test(token)) throw new Error('bad token');
  const parent = await folderId(folderName);
  const file = await findOne(`name='${token}.json' and '${parent}' in parents and trashed=false`);
  if (!file) return null;
  return JSON.parse((await google.downloadFile(file.id)).toString('utf8'));
}

// Link records created in the last `days` days, newest first: [{ id, token, createdTime }].
async function listRecords(folderName, days) {
  const parent = await folderId(folderName);
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const query = `'${parent}' in parents and trashed=false and createdTime > '${since}'`;
  const files = [];
  let pageToken = '';
  do {
    const r = await api('GET', `https://www.googleapis.com/drive/v3/files?fields=nextPageToken,files(id,name,createdTime)&orderBy=createdTime desc&pageSize=100&q=${encodeURIComponent(query)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`);
    files.push(...(r.files || []));
    pageToken = r.nextPageToken || '';
  } while (pageToken);
  return files.filter((f) => /\.json$/.test(f.name)).map((f) => ({ id: f.id, token: f.name.replace(/\.json$/, ''), createdTime: f.createdTime }));
}

async function loadRecordById(id) {
  return JSON.parse((await google.downloadFile(id)).toString('utf8'));
}

module.exports = { saveRecord, loadRecord, loadRecordById, listRecords, folderId };
