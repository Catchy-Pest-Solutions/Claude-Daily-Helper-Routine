// Briostack writes and the Remediation Quotes sheet, shared by send.js and
// sold.js. Every Briostack write is skipped in test mode unless the customer
// is one of config.testCustomerIds (lib/common.js mayWriteBriostack).
'use strict';

const cal = require('../../src/callReview/calendar');
const google = require('../../lead-followup/lib/google');
const sheetLib = require('../../inspection-findings/lib/sheet');
const drive = require('./drive');
const R = require('./record');

const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const COLUMNS = Object.keys(R.sheetRow({ quoteId: '', sentDate: '', rep: {}, customer: {}, scopes: [], options: { essential: {}, complete: {} }, checklist: [], calls: [], validUntil: '', status: '' }));

// The quote's 12509 service: the one the visit was booked on, else an open
// one, else a new one ($0 contract; the amounts are read-only).
async function ensureService(brio, record, contact, config) {
  const b = config.briostack;
  const services = await brio.getServices(record.customer.customerId);
  const usable = (s) => String(s.serviceCategoryId) === b.categoryId && ['CSC_ACTIVE', 'CSC_PENDING'].includes(s.statusId);
  const known = record.serviceId && services.find((s) => String(s.serviceId) === String(record.serviceId) && usable(s));
  const found = known || services.find(usable);
  if (found) return { serviceId: String(found.serviceId), created: false };
  const a = contact.serviceAddress || {};
  const missing = ['address', 'city', 'stateOrProvince', 'postalCode'].filter((k) => !a[k]);
  if (missing.length) throw new Error(`can't create the service: the address is missing ${missing.join(', ')}`);
  const svc = await brio.createService(record.customer.customerId, {
    customerId: record.customer.customerId,
    serviceCategoryId: b.categoryId,
    serviceContract: { contractType: 'CONTRACT_NUM', contractLength: 1 },
    serviceSchedule: { recurrence: 'ONETIME', customSequenceType: 'NONE' },
    serviceAddress: { address: a.address, ...(a.address2 ? { address2: a.address2 } : {}), city: a.city, stateOrProvince: a.stateOrProvince, countryCode: a.countryCode || 'USA', postalCode: a.postalCode },
  });
  if (!svc?.serviceId) throw new Error('Briostack returned no serviceId for the new service');
  return { serviceId: String(svc.serviceId), created: true };
}

const setInstructions = (brio, record, serviceId, text) =>
  brio.updateService(record.customer.customerId, serviceId, { initialServiceInstructions: text, regularServiceInstructions: text });

// Crew-day appointments: Initial (13026), unassigned, priced.
async function createJobAppointments(brio, record, serviceId, plan, config) {
  const b = config.briostack;
  const made = [];
  for (const a of plan.appointments) {
    const appt = await brio.createServiceAppointment(record.customer.customerId, serviceId, {
      customerId: record.customer.customerId,
      serviceId,
      serviceCategoryId: b.categoryId,
      appointmentTypeId: b.initialTypeId,
      appointmentName: b.initialName,
      appointmentDate: a.date,
      duration: (a.hours || b.jobDayHours) * 60,
      price: a.price,
    });
    made.push({ appointmentId: String(appt?.appointmentId || ''), date: a.date, price: a.price, ...(a.visit ? { visit: a.visit } : {}) });
  }
  return made;
}

function officeTask(record, plan, config, nowMs) {
  const t = config.briostack.officeTask;
  const test = config.testMode;
  return {
    title: `${test ? 'TEST ' : ''}${plan.task.title}`.slice(0, 120),
    taskTypeId: t.taskTypeId,
    statusId: 'ORDER_REQMNT_CREATED',
    description: plan.task.description,
    partyId: record.customer.customerId,
    // Unassigned (any office staff); test mode: Daniel.
    ...((test ? t.testEmployeeId : t.employeeId) ? { employeeId: test ? t.testEmployeeId : t.employeeId } : {}),
    startDate: cal.easternIso(nowMs),
    dueDate: cal.easternIso(cal.easternToMs(cal.nextBusinessDay(cal.toEastern(nowMs).date), '12:00')),
  };
}

// One entry on the Communications tab.
function logEntry(brio, record, { subject, content, typeId, contactMethodId, nowMs }) {
  const body = { subject, content, communicationTypeId: typeId, date: cal.easternIso(nowMs) };
  if (contactMethodId) body.contactMethods = [{ contactMethodId: String(contactMethodId) }];
  return brio.createCommunication(record.customer.customerId, body);
}

// ---------- the sheet (CSV through Drive, like the inspection findings sheet) ----------

async function sheetId(config) {
  if (config.sheetId) return config.sheetId;
  const name = config.sheetName || 'Remediation Quotes';
  const found = await drive.find(`name='${name}' and mimeType='${SHEET_MIME}' and trashed=false`, 'id', 2);
  if (found.length) return found[0].id;
  const parent = await drive.rootFolder(config.driveFolder);
  const { id } = await drive.api('POST', 'files?fields=id', { json: { name, mimeType: SHEET_MIME, parents: [parent] } });
  await writeSheet(id, []);
  return id;
}

async function writeSheet(id, items) {
  const extra = [...new Set(items.flatMap((it) => Object.keys(it)))].filter((c) => c && !COLUMNS.includes(c));
  const cols = [...COLUMNS, ...extra];
  const rows = [cols, ...items.map((it) => cols.map((c) => it[c] ?? ''))];
  const res = await fetch(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${await google.accessToken()}`, 'Content-Type': 'text/csv' },
    body: sheetLib.toCsv(rows),
  });
  if (!res.ok) throw new Error(`sheet write -> ${res.status} ${(await res.text()).slice(0, 120)}`);
}

// Adds or replaces the quote's row (by Quote ID), newest first; other
// columns Daniel adds by hand are kept.
async function upsertSheetRow(config, row) {
  const id = await sheetId(config);
  const { items } = await sheetLib.readSheet(id);
  const i = items.findIndex((it) => it['Quote ID'] === row['Quote ID']);
  if (i >= 0) items[i] = { ...items[i], ...row };
  else items.unshift(row);
  await writeSheet(id, items);
  return sheetLib.sheetUrl(id);
}

module.exports = { ensureService, setInstructions, createJobAppointments, officeTask, logEntry, upsertSheetRow, COLUMNS };
