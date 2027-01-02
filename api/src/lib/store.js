import { randomUUID } from 'node:crypto';
import { APPLICATION_STATUSES, normalizeApplication } from './applications.js';
import { assertUnitVacant, normalizeLease } from './leases.js';
import { normalizeInvoice } from './invoices.js';
import { LEDGER_CHANGED, normalizeAdjustment } from './ledgerAdjustments.js';
import { normalizeServiceRequest } from './serviceRequests.js';
import { ROLE } from './permissions.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';
import { resolvePersonContact } from './people.js';
import { createSqlStore } from './sqlStore.js';
import { SEEDED_PROPERTIES, SEEDED_UNITS } from './propertySeed.js';

export { ConflictError, NotFoundError, ValidationError } from './errors.js';

function clone(value) {
  return structuredClone(value);
}

export function createMemoryStore() {
  const db = {
    properties: clone(SEEDED_PROPERTIES),
    units: clone(SEEDED_UNITS),
    people: [],
    officeUsers: [],
    applications: [],
    leases: [],
    invoices: [],
    payments: [],
    paymentCheckouts: [],
    ledgerAdjustments: [],
    serviceRequests: [],
    tenantCommunicationState: [],
    communicationLog: [],
    consentRequests: [],
    consentCodes: [],
    consentEvents: [],
  };

  return {
    kind: 'memory',
    listProperties: async () => clone(db.properties),
    listUnits: async (propertyId) =>
      clone(propertyId ? db.units.filter((u) => u.propertyId === propertyId) : db.units),
    getUnit: async (id) => clone(db.units.find((u) => u.id === id) || null),

    async upsertPerson({ displayName, email = '', phone = '', autoCommunicationsEnabled }) {
      const contact = resolvePersonContact({ email, phone });
      let person = db.people.find((p) => p.emailKey === contact.emailKey);
      if (!person) {
        person = {
          id: `person-${randomUUID()}`,
          displayName: String(displayName || '').trim(),
          email: contact.email,
          emailKey: contact.emailKey,
          phone: contact.phone,
          stripeCustomerId: '',
          autoCommunicationsEnabled: Boolean(autoCommunicationsEnabled),
          emailConsentStatus: '',
          emailConsentValue: '',
          smsConsentStatus: '',
          smsConsentValue: '',
          manualCheckStatus: '',
        };
        db.people.push(person);
      } else {
        person.displayName = String(displayName || person.displayName).trim();
        if (contact.email) person.email = contact.email;
        if (contact.phone) person.phone = contact.phone;
        if (autoCommunicationsEnabled != null) {
          person.autoCommunicationsEnabled = Boolean(autoCommunicationsEnabled);
        }
      }
      return clone(person);
    },
    listPeople: async () => clone(db.people),
    getPersonByEmail: async (email) => {
      const emailKey = String(email || '').trim().toLowerCase();
      return clone(db.people.find((p) => p.emailKey === emailKey) || null);
    },
    getPerson: async (id) => clone(db.people.find((p) => p.id === id) || null),
    async updatePerson(id, { displayName, email, phone, autoCommunicationsEnabled }) {
      const person = db.people.find((p) => p.id === id);
      if (!person) throw new NotFoundError('Person not found.');
      if (displayName != null) person.displayName = String(displayName).trim();
      if (phone != null) person.phone = String(phone).trim();
      if (autoCommunicationsEnabled != null) {
        person.autoCommunicationsEnabled = Boolean(autoCommunicationsEnabled);
      }
      if (email != null) {
        const emailKey = String(email).trim().toLowerCase();
        if (!emailKey) throw new ValidationError('email is required');
        const conflict = db.people.find((p) => p.emailKey === emailKey && p.id !== id);
        if (conflict) throw new ConflictError('Another person already uses that email.');
        person.email = String(email).trim();
        person.emailKey = emailKey;
      }
      return clone(person);
    },
    async updatePersonStripeCustomerId(id, stripeCustomerId) {
      const person = db.people.find((p) => p.id === id);
      if (!person) throw new NotFoundError('Person not found.');
      person.stripeCustomerId = String(stripeCustomerId || '').trim();
      return clone(person);
    },
    async updateUnit(id, patch) {
      const unit = db.units.find((u) => u.id === id);
      if (!unit) throw new NotFoundError('Unit not found.');
      if (patch.available != null) unit.available = Boolean(patch.available);
      return clone(unit);
    },

    async createApplication(input) {
      const row = normalizeApplication({ ...input, id: `app-${randomUUID()}`, status: 'submitted' });
      db.applications.push(row);
      return clone(row);
    },
    listApplications: async () => clone(db.applications),
    getApplication: async (id) => clone(db.applications.find((a) => a.id === id) || null),
    async updateApplicationStatus(id, status, extras = {}) {
      const row = db.applications.find((a) => a.id === id);
      if (!row) throw new NotFoundError('Application not found.');
      if (!APPLICATION_STATUSES.includes(status)) throw new ValidationError('Unknown application status.');
      row.status = status;
      Object.assign(row, extras);
      return clone(row);
    },

    async createLease(input) {
      const row = normalizeLease({ ...input, id: input.id || `lease-${randomUUID()}`, status: input.status || 'active' });
      assertUnitVacant(db.leases, row.unitId, row.id);
      if (!db.units.some((u) => u.id === row.unitId)) throw new NotFoundError('Unit not found.');
      db.leases.push(row);
      return clone(row);
    },
    async updateLease(id, patch) {
      const row = db.leases.find((l) => l.id === id);
      if (!row) throw new NotFoundError('Lease not found.');
      Object.assign(
        row,
        normalizeLease({
          ...row,
          ...patch,
          id,
          terms: { ...row.terms, ...patch.terms },
        }),
      );
      return clone(row);
    },
    listLeases: async () => clone(db.leases),
    getLease: async (id) => clone(db.leases.find((l) => l.id === id) || null),
    getActiveLeaseForUnit: async (unitId) =>
      clone(db.leases.find((l) => l.unitId === unitId && l.status === 'active') || null),
    getLeasesForPerson: async (personId) => clone(db.leases.filter((l) => l.personId === personId)),

    async createInvoice(input) {
      const row = normalizeInvoice({
        ...input,
        id: input.id || `inv-${randomUUID()}`,
        status: input.status || 'open',
        lateFeeCents: input.lateFeeCents ?? 0,
      });
      if (!db.leases.some((l) => l.id === row.leaseId)) throw new NotFoundError('Lease not found.');
      const dup = db.invoices.find(
        (i) => i.leaseId === row.leaseId && i.periodStart === row.periodStart && i.periodEnd === row.periodEnd,
      );
      if (dup) throw new ConflictError('An invoice already exists for that period.');
      db.invoices.push(row);
      return clone(row);
    },
    listInvoices: async () => clone(db.invoices),
    getInvoice: async (id) => clone(db.invoices.find((i) => i.id === id) || null),
    getInvoiceByStripeId: async (stripeInvoiceId) =>
      clone(db.invoices.find((i) => i.stripeInvoiceId === stripeInvoiceId) || null),
    async updateInvoice(id, patch) {
      const row = db.invoices.find((i) => i.id === id);
      if (!row) throw new NotFoundError('Invoice not found.');
      Object.assign(row, patch);
      return clone(row);
    },
    async createPayment(input) {
      const payment = {
        id: input.id || `pay-${randomUUID()}`,
        invoiceId: input.invoiceId,
        amountCents: Number(input.amountCents),
        stripeEventId: input.stripeEventId || '',
        stripePaymentIntentId: input.stripePaymentIntentId || '',
        receiptUrl: input.receiptUrl || '',
        source: input.source || 'stripe',
        method: input.method || '',
        notes: input.notes || '',
        recordedBy: input.recordedBy || '',
        reversedCents: 0,
        createdAt: input.createdAt || new Date().toISOString(),
      };
      if (payment.stripeEventId && db.payments.some((p) => p.stripeEventId === payment.stripeEventId)) {
        return clone(db.payments.find((p) => p.stripeEventId === payment.stripeEventId));
      }
      db.payments.push(payment);
      return clone(payment);
    },
    listPayments: async (invoiceId) =>
      clone(invoiceId ? db.payments.filter((p) => p.invoiceId === invoiceId) : db.payments),

    async createPaymentCheckout(input) {
      if (db.paymentCheckouts.some((row) => row.id === input.id)) {
        throw new ConflictError('Checkout already recorded.');
      }
      const now = new Date().toISOString();
      const row = {
        id: input.id,
        leaseId: input.leaseId,
        personId: input.personId,
        amountCents: Number(input.amountCents),
        status: input.status || 'open',
        stripePaymentIntentId: '',
        unappliedCents: 0,
        createdAt: now,
        updatedAt: now,
      };
      db.paymentCheckouts.push(row);
      return clone(row);
    },
    getPaymentCheckout: async (id) => clone(db.paymentCheckouts.find((row) => row.id === id) || null),
    listPaymentCheckouts: async (leaseId) => clone(db.paymentCheckouts.filter((row) => row.leaseId === leaseId)),
    async transitionPaymentCheckout(id, fromStatuses, patch) {
      const row = db.paymentCheckouts.find((entry) => entry.id === id);
      if (!row || !fromStatuses.includes(row.status)) return null;
      row.status = patch.status;
      if (patch.stripePaymentIntentId != null) row.stripePaymentIntentId = patch.stripePaymentIntentId;
      if (patch.unappliedCents != null) row.unappliedCents = patch.unappliedCents;
      row.updatedAt = new Date().toISOString();
      return clone(row);
    },

    getPaymentCheckoutByPaymentIntent: async (paymentIntentId) =>
      clone(db.paymentCheckouts.find((row) => row.stripePaymentIntentId === paymentIntentId) || null),

    /** One correction: history row plus the invoice/payment change it describes. See ledger.js. */
    async recordLedgerChange({ adjustment, newInvoice, invoice, payment }) {
      const existing =
        adjustment.stripeKey && db.ledgerAdjustments.find((row) => row.stripeKey === adjustment.stripeKey);
      if (existing) return { duplicate: true, adjustment: clone(existing) };
      const invoiceRow = invoice && db.invoices.find((row) => row.id === invoice.id);
      const paymentRow = payment && db.payments.find((row) => row.id === payment.id);
      if (
        (invoice &&
          (invoiceRow?.amountCents !== invoice.expected.amountCents ||
            invoiceRow?.paidCents !== invoice.expected.paidCents)) ||
        (payment && paymentRow?.reversedCents !== payment.expectedReversedCents)
      ) {
        throw new ConflictError(LEDGER_CHANGED);
      }
      const created = newInvoice ? await this.createInvoice(newInvoice) : null;
      if (invoiceRow) Object.assign(invoiceRow, invoice.patch);
      if (paymentRow) paymentRow.reversedCents = payment.reversedCents;
      const row = normalizeAdjustment({ ...adjustment, invoiceId: created?.id || adjustment.invoiceId });
      db.ledgerAdjustments.push(row);
      return {
        duplicate: false,
        adjustment: clone(row),
        invoice: created || clone(invoiceRow || null),
        payment: clone(paymentRow || null),
      };
    },
    listLedgerAdjustments: async ({ leaseId, stripePaymentIntentId } = {}) =>
      clone(
        db.ledgerAdjustments.filter(
          (row) =>
            (!leaseId || row.leaseId === leaseId) &&
            (!stripePaymentIntentId || row.stripePaymentIntentId === stripePaymentIntentId),
        ),
      ),

    async createServiceRequest(input) {
      const row = normalizeServiceRequest({
        ...input,
        id: input.id || `sr-${randomUUID()}`,
        status: input.status || 'open',
      });
      db.serviceRequests.push(row);
      return clone(row);
    },
    listServiceRequests: async () => clone(db.serviceRequests),
    getServiceRequest: async (id) => clone(db.serviceRequests.find((r) => r.id === id) || null),
    async updateServiceRequest(id, patch) {
      const row = db.serviceRequests.find((r) => r.id === id);
      if (!row) throw new NotFoundError('Service request not found.');
      Object.assign(row, patch);
      return clone(row);
    },

    async getTenantCommunicationState(leaseId) {
      return clone(db.tenantCommunicationState.find((row) => row.leaseId === leaseId) || null);
    },
    async upsertTenantCommunicationState(leaseId, patch) {
      let row = db.tenantCommunicationState.find((entry) => entry.leaseId === leaseId);
      if (!row) {
        row = {
          leaseId,
          lastSentDate: '',
          lastMessageType: '',
          lastInvoiceNoticePeriod: '',
          updatedAt: new Date().toISOString(),
        };
        db.tenantCommunicationState.push(row);
      }
      Object.assign(row, patch, { leaseId, updatedAt: new Date().toISOString() });
      return clone(row);
    },
    async getCommunicationLogForLeaseDate(leaseId, sentDate) {
      return clone(
        db.communicationLog.find((row) => row.leaseId === leaseId && row.sentDate === sentDate) || null,
      );
    },
    async createCommunicationLog(input) {
      const row = {
        id: input.id || `comm-${randomUUID()}`,
        leaseId: input.leaseId,
        messageType: input.messageType,
        sentDate: input.sentDate,
        recipientEmail: input.recipientEmail || '',
        recipientPhone: input.recipientPhone || '',
        emailSent: Boolean(input.emailSent),
        smsSent: Boolean(input.smsSent),
        preview: Boolean(input.preview),
        periodStart: input.periodStart || '',
        createdAt: input.createdAt || new Date().toISOString(),
      };
      const dup = db.communicationLog.find(
        (entry) => entry.leaseId === row.leaseId && entry.sentDate === row.sentDate,
      );
      if (dup) throw new ConflictError('A communication was already logged for that lease and date.');
      db.communicationLog.push(row);
      return clone(row);
    },
    async listCommunicationLog(leaseId) {
      const rows = leaseId
        ? db.communicationLog.filter((row) => row.leaseId === leaseId)
        : db.communicationLog;
      return clone(rows);
    },

    async createConsentRequest({ personId, tokenHash, source, verifiedEmail = '', createdBy = '', expiresAt }) {
      const row = { id: `consent-${randomUUID()}`, personId, tokenHash, source, verifiedEmail, createdBy, expiresAt };
      db.consentRequests.push(row);
      return clone(row);
    },
    getConsentRequestByTokenHash: async (tokenHash) =>
      clone(db.consentRequests.find((row) => row.tokenHash === tokenHash) || null),
    async reserveConsentCode({ requestId, channel, codeHash, sentTo, now, expiresAt, cooldownBefore, maxSends }) {
      const next = { codeHash, sentTo, attempts: 0, lastSentAt: now, expiresAt };
      const row = db.consentCodes.find((c) => c.requestId === requestId && c.channel === channel);
      if (!row) {
        db.consentCodes.push({ requestId, channel, sends: 1, ...next });
        return true;
      }
      if (row.sends >= maxSends || row.lastSentAt > cooldownBefore) return false;
      Object.assign(row, next, { sends: row.sends + 1 });
      return true;
    },
    getConsentCode: async (requestId, channel) =>
      clone(db.consentCodes.find((c) => c.requestId === requestId && c.channel === channel) || null),
    async releaseConsentCode(requestId, channel) {
      const row = db.consentCodes.find((c) => c.requestId === requestId && c.channel === channel);
      if (row) Object.assign(row, { lastSentAt: new Date(0), expiresAt: new Date(0) });
    },
    async takeConsentCodeAttempt({ requestId, channel, now, maxAttempts }) {
      const row = db.consentCodes.find((c) => c.requestId === requestId && c.channel === channel);
      if (!row || row.attempts >= maxAttempts || row.expiresAt <= now) return null;
      row.attempts += 1;
      return clone(row);
    },
    async recordConsentDecisions({ personId, requestId, decisions, wordingVersion, now }) {
      const person = db.people.find((p) => p.id === personId);
      if (!person) throw new NotFoundError('Person not found.');
      for (const row of decisions) {
        if (row.channel !== 'manual') {
          person[`${row.channel}ConsentStatus`] = row.decision;
          person[`${row.channel}ConsentValue`] = row.contactValue;
        }
        db.consentEvents.push({ personId, requestId, wordingVersion, createdAt: now, ...row });
      }
      person.manualCheckStatus = decisions.find((row) => row.channel === 'manual')?.decision || '';
      person.autoCommunicationsEnabled = [person.emailConsentStatus, person.smsConsentStatus].some((s) =>
        s.startsWith('granted'),
      );
      db.consentCodes = db.consentCodes.filter((c) => c.requestId !== requestId);
      return clone(person);
    },
    /** Tests only: the SQL table is read by hand when an audit is needed. */
    listConsentEvents: async (personId) => clone(db.consentEvents.filter((row) => row.personId === personId)),

    listOfficeUsers: async () => clone(db.officeUsers),
    async upsertOfficeUser(input) {
      const emails = Array.isArray(input.emails) ? input.emails : [];
      let row = db.officeUsers.find(
        (u) =>
          String(u.userId).toLowerCase() === String(input.userId || '').toLowerCase() ||
          emails.some((e) => (u.emails || []).map((x) => x.toLowerCase()).includes(String(e).toLowerCase())),
      );
      if (!row) {
        row = {
          id: input.id || `ou-${randomUUID()}`,
          userId: input.userId,
          userDetails: input.userDetails || '',
          emails,
          roles: input.roles || [ROLE.PROPERTY_MANAGER],
          extraPermissions: input.extraPermissions || [],
          deniedPermissions: input.deniedPermissions || [],
          status: input.status || 'active',
        };
        db.officeUsers.push(row);
      } else {
        Object.assign(row, input, { emails: emails.length ? emails : row.emails });
      }
      return clone(row);
    },
  };
}

let singleton;

export function getStore() {
  if (!singleton) {
    const sql = String(process.env.SQL_CONNECTION_STRING || '').trim();
    singleton = sql && sql !== 'REPLACE_ME' ? createSqlStore(sql) : createMemoryStore();
  }
  return singleton;
}

export function resetStoreForTests(store) {
  singleton = store || createMemoryStore();
  return singleton;
}

export function setStore(store) {
  singleton = store;
  return singleton;
}
