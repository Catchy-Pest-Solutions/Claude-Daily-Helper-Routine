// Briostack REST calls the follow-up makes. Confirmed against the live API
// (Oct 21, 2026):
// - Auth: X-Api-Key. Bursts return {"message":"Too Many Requests"}, so calls
//   go one at a time with a pause and a retry.
// - GET customers/{id} has primaryPhone/secondaryPhone {number (E.164),
//   textNotifications, contactMethodId}, primaryEmail {address,
//   contactMethodId}, primaryAddress, dateAcquired (the creation time, with a
//   -06:00 offset). No field says whether a phone is a cell.
// - GET customers/{id}/services: serviceCategoryName (may have trailing
//   spaces), statusId (CSC_PENDING, CSC_SCRATCH = scratched, ...),
//   initialAmount, regularAmount. "Quote -" services carry the quoted price
//   in regularAmount with initialAmount 0.
// - GET customers/{id}/appointments: appointmentDate (YYYY-MM-DD),
//   appointmentTypeName ("Place Holder" for quotes, not a real visit),
//   statusId (SVC_TICK_ACTIVE open), arrivalFrom/arrivalThru ("11:00:00").
// - Communications: GET customers/{id}/communications lists entries
//   (subject, communicationTypeId PHONE_COMMUNICATION/EMAIL_COMMUNICATION/
//   SMS, createdBy, date); GET .../communications/{cid} adds content. ATS
//   copies each call there as a PHONE_COMMUNICATION by "system" (see
//   parseAtsCommunication). POST .../communications with subject, content,
//   communicationTypeId, date, contactMethods [{contactMethodId}] adds an
//   entry that only shows on the Communications tab and sends nothing.
//   POST .../communications/{cid}/documents (multipart) attaches a file.
// - Documents: POST customers/{id}/documents (multipart file, name,
//   isVisibleToCustomer, isVisibleToTechnician) adds a file to the Documents
//   tab. Briostack's own Service Agreement PDF is there too (documentTypeId
//   SERVICE_AGREEMENT). The API has no e-signature or send-agreement call
//   (openapi.json at /api-docs, checked Dec 1, 2026). The closest thing is a
//   service's collectSignatureOnNextAppointment flag: the technician
//   collects the signature at the next visit.
// - Service instructions (Dec 8, 2026, tested on service 10002):
//   initialServiceInstructions and regularServiceInstructions are only on a
//   single GET customers/{id}/services/{sid}; the services lists leave them
//   out. PATCH with just one of them changes only that field (204); line
//   breaks are kept. Each must be 1-255 characters: "" and 256+ return 400
//   "... size must be between 1 and 255", so they can't be cleared.
// - Webhooks: GET/POST webhooks, PATCH webhooks/{id}; no DELETE. Needs a key
//   whose user is an administrator.
const { requireEnv } = require('./env');

const BASE = 'https://catchypestsolutions.briostack.io/rest/v1/';

const INSTRUCTIONS_MAX = 255;

// { initial, regular } -> the PATCH body for a service's instructions. Only
// the keys given are sent; a key left out keeps its saved text. Throws on an
// empty or over-255 value (Briostack would answer 400) or when neither is given.
function serviceInstructionsPatch({ initial, regular } = {}) {
  const body = {};
  for (const [key, field] of [['initial', 'initialServiceInstructions'], ['regular', 'regularServiceInstructions']]) {
    const value = key === 'initial' ? initial : regular;
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new Error(`${key} service instructions must be a string`);
    if (!value.trim()) throw new Error(`${key} service instructions can't be empty (Briostack can't clear them)`);
    if (value.length > INSTRUCTIONS_MAX) {
      throw new Error(`${key} service instructions are ${value.length} characters; Briostack allows ${INSTRUCTIONS_MAX}`);
    }
    body[field] = value;
  }
  if (!Object.keys(body).length) throw new Error('Give initial and/or regular service instructions');
  return body;
}

function createBriostack({ apiKey = requireEnv(['BRIOSTACK_API_KEY']).BRIOSTACK_API_KEY, baseUrl = process.env.BRIOSTACK_BASE_URL || BASE, pauseMs = 1200, fetchImpl = fetch } = {}) {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  let requests = 0;

  async function call(method, path, { json, form } = {}) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { 'X-Api-Key': apiKey, ...(json ? { 'Content-Type': 'application/json' } : {}) },
        body: json ? JSON.stringify(json) : form,
      });
      requests++;
      const text = await res.text();
      if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
      if (text.includes('Too Many Requests')) {
        await new Promise((r) => setTimeout(r, pauseMs * (attempt + 2)));
        continue;
      }
      if (!res.ok) {
        let msg = text.slice(0, 160);
        try {
          msg = JSON.parse(text).message || msg;
        } catch {
          // not JSON
        }
        const err = new Error(`Briostack ${method} ${path.split('?')[0]} -> ${res.status} ${msg}`);
        err.status = res.status;
        throw err;
      }
      try {
        return text ? JSON.parse(text) : null;
      } catch {
        return text;
      }
    }
    throw new Error(`Briostack ${method} ${path.split('?')[0]} kept returning Too Many Requests`);
  }

  const list = async (path) => {
    const r = await call('GET', path);
    return Array.isArray(r) ? r : [];
  };

  return {
    getCustomer: (id) => call('GET', `customers/${id}`),
    getServices: (id) => list(`customers/${id}/services`),
    // The list leaves out collectSignatureOnNextAppointment; a single GET has it.
    getService: (id, sid) => call('GET', `customers/${id}/services/${sid}`),
    // PATCH customers/{id}/services/{sid}: only the fields sent change (204).
    updateService: (id, sid, body) => call('PATCH', `customers/${id}/services/${sid}`, { json: body }),
    // { initial, regular } from one service; null where none are saved.
    getServiceInstructions: async (id, sid) => {
      const svc = await call('GET', `customers/${id}/services/${sid}`);
      return {
        initial: svc?.initialServiceInstructions ?? null,
        regular: svc?.regularServiceInstructions ?? null,
      };
    },
    // Sets either or both; the other fields of the service are untouched.
    setServiceInstructions: async (id, sid, { initial, regular } = {}) =>
      call('PATCH', `customers/${id}/services/${sid}`, { json: serviceInstructionsPatch({ initial, regular }) }),
    getAppointments: (id) => list(`customers/${id}/appointments`),
    // Pages of 100 (the API's maximum limit).
    listCommunications: async (id) => {
      const all = [];
      for (let start = 0; start < 2000; start += 100) {
        const page = await list(`customers/${id}/communications?limit=100&start=${start}`);
        all.push(...page);
        if (page.length < 100) break;
      }
      return all;
    },
    getCommunication: (id, cid) => call('GET', `customers/${id}/communications/${cid}`),
    createCommunication: (id, body) => call('POST', `customers/${id}/communications`, { json: body }),
    uploadDocument: (id, cid, { filename, mimeType, data }) => {
      const form = new FormData();
      form.append('file', new Blob([data], { type: mimeType }), filename);
      return call('POST', `customers/${id}/communications/${cid}/documents`, { form });
    },
    // POST customers/{id}/documents (multipart: file, name, isVisibleToCustomer,
    // isVisibleToTechnician). Shows on the customer's Documents tab and in the
    // customer portal. A document with the same name is deactivated.
    uploadCustomerDocument: (id, { filename, name, mimeType, data, visibleToCustomer = true, visibleToTechnician = true }) => {
      const form = new FormData();
      form.append('file', new Blob([data], { type: mimeType }), filename);
      if (name) form.append('name', name);
      form.append('isVisibleToCustomer', String(visibleToCustomer));
      form.append('isVisibleToTechnician', String(visibleToTechnician));
      return call('POST', `customers/${id}/documents`, { form });
    },
    listEmployees: () => list('employees?limit=100'),
    // Open tasks for the whole account (a dozen or so); filtering by
    // customer (partyId) isn't supported, so callers match party.partyId.
    listOpenTasks: () => list(`tasks?limit=100&filter=${encodeURIComponent('statusId="ORDER_REQMNT_CREATED"')}`),
    getTask: (taskId) => call('GET', `tasks/${taskId}`),
    // POST tasks/{id}/notes { subject, detail }: a note on the task (cancel form AI summary).
    addTaskNote: (taskId, body) => call('POST', `tasks/${taskId}/notes`, { json: body }),
    // Used by the call review's system-task step (src/callReview/systemTasks.js).
    // filter works on createdBy, taskTypeId (= and <>), statusId, createdDate
    // (with an offset); list records leave out description.
    listTasks: (filter) => list(`tasks?limit=100&filter=${encodeURIComponent(filter)}`),
    // The list record (not GET customers/{id}) carries amountDue, balance and
    // daysPastDue (Dec 1, 2026).
    findCustomerById: async (id) => (await list(`customers?filter=${encodeURIComponent(`customerId="${id}"`)}`))[0] || null,
    // totalAmount, paidAmount, statusId (INVOICE_READY = unpaid).
    findInvoice: async (id) => (await list(`invoices?filter=${encodeURIComponent(`invoiceId="${id}"`)}`))[0] || null,
    getServiceById: (id) => call('GET', `services/${id}`),
    // Used by the inspection findings routine (not by the follow-up).
    findCustomersByPhone: (e164) => list(`customers?filter=${encodeURIComponent(`primaryPhone.number="${e164}"`)}`),
    // Up to 100 customers matching a filter expression, lowest customerId
    // first. start/page are ignored on /customers; page by adding
    // `customerId > <last id>` to the filter (textable-sync/sync.js).
    listCustomers: (expr) => list(`customers?limit=100&filter=${encodeURIComponent(expr)}`),
    createTask: (body) => call('POST', 'tasks', { json: body }),
    // PATCH tasks/{id} with any of the POST fields (title, description, ...).
    updateTask: (taskId, body) => call('PATCH', `tasks/${taskId}`, { json: body }),
    // filter on appointmentDate works on the top-level list (Nov 6, 2026).
    listAppointmentsOn: (ymd, start = 0) => list(`appointments?limit=100&start=${start}&filter=${encodeURIComponent(`appointmentDate="${ymd}"`)}`),
    // Used by the weekly payroll commissions (payroll/collect.js). Date-range
    // filters work on the top-level list (Nov 24, 2026). List records lack
    // technicianCommissionableAmount / salesCommissionableAmount; only
    // GET appointments/{id} has them.
    listAppointmentsBetween: (from, thru, start = 0) =>
      list(`appointments?limit=100&start=${start}&sort-by=appointmentId&filter=${encodeURIComponent(`appointmentDate>="${from}" and appointmentDate<="${thru}"`)}`),
    getAppointment: (id) => call('GET', `appointments/${id}`),
    listWebhooks: () => list('webhooks'),
    createWebhook: (body) => call('POST', 'webhooks', { json: body }),
    patchWebhook: (wid, body) => call('PATCH', `webhooks/${wid}`, { json: body }),
    requestCount: () => requests,
  };
}

// ATS's copy of a call on the Communications tab. Content looks like:
//   Incoming Call
//   Call Started: 10/21/2026 1:19PM EDT
//   Call Answered: ...
//   Caller Name: ...
//   Phone Number Dialed: (828) 263-4804
//   Answered by Extension: 103
//
//   Call Summary:
//   <summary>
//
//   Transcription: Speaker 0: ...
function parseAtsCommunication(content) {
  const text = String(content || '').replace(/\r\n/g, '\n');
  const transcriptAt = text.search(/^\s*Transcription:/m);
  if (transcriptAt < 0) return null;
  const summary = /Call Summary:\s*([\s\S]*?)\s*$/.exec(text.slice(0, transcriptAt))?.[1]?.trim() || '';
  const transcription = text.slice(transcriptAt).replace(/^\s*Transcription:\s*/, '').trim();
  const ext = /Answered by Extension:\s*(\d{3})/.exec(text)?.[1] || null;
  const direction = /^\s*Outgoing/i.test(text) ? 'outbound' : /^\s*Incoming/i.test(text) ? 'inbound' : null;
  return { summary, transcription, ext: ext ? Number(ext) : null, direction };
}

module.exports = { createBriostack, parseAtsCommunication, serviceInstructionsPatch, INSTRUCTIONS_MAX };
