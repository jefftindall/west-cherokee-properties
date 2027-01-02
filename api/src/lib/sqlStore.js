import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sql from 'mssql';
import { randomUUID } from 'node:crypto';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';
import { APPLICATION_STATUSES, normalizeApplication } from './applications.js';
import { assertUnitVacant, normalizeLease } from './leases.js';
import { normalizeInvoice } from './invoices.js';
import { LEDGER_CHANGED, normalizeAdjustment } from './ledgerAdjustments.js';
import { normalizeServiceRequest } from './serviceRequests.js';
import { ROLE } from './permissions.js';
import { SEEDED_PROPERTIES, SEEDED_UNITS } from './propertySeed.js';
import { resolvePersonContact } from './people.js';

const schemaPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../db/schema.sql');

function parseJson(value, fallback) {
  try {
    return JSON.parse(value || JSON.stringify(fallback));
  } catch {
    return fallback;
  }
}

const PEOPLE_SELECT =
  'id, display_name AS displayName, email, email_key AS emailKey, phone, stripe_customer_id AS stripeCustomerId, auto_communications_enabled AS autoCommunicationsEnabled, email_consent_status AS emailConsentStatus, email_consent_value AS emailConsentValue, sms_consent_status AS smsConsentStatus, sms_consent_value AS smsConsentValue, manual_check_status AS manualCheckStatus';

function mapPersonRow(row) {
  if (!row) return null;
  return {
    ...row,
    stripeCustomerId: row.stripeCustomerId || '',
    autoCommunicationsEnabled: Boolean(row.autoCommunicationsEnabled),
    emailConsentStatus: row.emailConsentStatus || '',
    emailConsentValue: row.emailConsentValue || '',
    smsConsentStatus: row.smsConsentStatus || '',
    smsConsentValue: row.smsConsentValue || '',
    manualCheckStatus: row.manualCheckStatus || '',
  };
}

export function createSqlStore(connectionString) {
  let poolPromise;

  async function pool() {
    if (!poolPromise) {
      poolPromise = sql.connect(connectionString).then(async (connected) => {
        const schema = fs.readFileSync(schemaPath, 'utf8');
        await connected.request().batch(schema);
        await seedIfEmpty(connected);
        return connected;
      });
    }
    return poolPromise;
  }

  async function seedIfEmpty(connected) {
    const count = await connected.request().query('SELECT COUNT(*) AS n FROM dbo.properties');
    if (count.recordset[0].n > 0) return;
    const propertyValues = SEEDED_PROPERTIES.map(
      (p) =>
        `('${p.id}', '${p.slug}', '${p.title.replaceAll("'", "''")}', '${p.city}', '${p.state}', '${p.address.replaceAll("'", "''")}')`,
    ).join(',\n      ');
    const unitValues = SEEDED_UNITS.map(
      (u) =>
        `('${u.id}', '${u.propertyId}', '${u.label.replaceAll("'", "''")}', ${u.bedrooms}, ${u.bathrooms}, ${u.available ? 1 : 0})`,
    ).join(',\n      ');
    await connected.request().query(`
      INSERT INTO dbo.properties (id, slug, title, city, state, address) VALUES
      ${propertyValues};
      INSERT INTO dbo.units (id, property_id, label, bedrooms, bathrooms, available) VALUES
      ${unitValues};
    `);
  }

  /** `request` starts a request on the pool or inside a transaction. */
  async function insertInvoice(request, input) {
    const row = normalizeInvoice({
      ...input,
      id: input.id || `inv-${randomUUID()}`,
      status: input.status || 'open',
      lateFeeCents: input.lateFeeCents ?? 0,
    });
    const dup = await request()
      .input('leaseId', sql.NVarChar, row.leaseId)
      .input('periodStart', sql.Date, row.periodStart)
      .input('periodEnd', sql.Date, row.periodEnd)
      .query(
        'SELECT id FROM dbo.invoices WHERE lease_id = @leaseId AND period_start = @periodStart AND period_end = @periodEnd',
      );
    if (dup.recordset[0]) throw new ConflictError('An invoice already exists for that period.');
    await request()
      .input('id', sql.NVarChar, row.id)
      .input('leaseId', sql.NVarChar, row.leaseId)
      .input('periodStart', sql.Date, row.periodStart)
      .input('periodEnd', sql.Date, row.periodEnd)
      .input('amountCents', sql.Int, row.amountCents)
      .input('paidCents', sql.Int, row.paidCents)
      .input('status', sql.NVarChar, row.status)
      .input('billingSource', sql.NVarChar, row.billingSource)
      .input('lateFeeCents', sql.Int, row.lateFeeCents)
      .query(
        `INSERT INTO dbo.invoices (id, lease_id, period_start, period_end, amount_cents, paid_cents, status, billing_source, late_fee_cents)
         VALUES (@id, @leaseId, @periodStart, @periodEnd, @amountCents, @paidCents, @status, @billingSource, @lateFeeCents)`,
      );
    return row;
  }

  return {
    kind: 'sql',
    async listProperties() {
      const p = await pool();
      const result = await p.request().query('SELECT id, slug, title, city, state, address FROM dbo.properties');
      return result.recordset;
    },
    async listUnits(propertyId) {
      const p = await pool();
      const req = p.request();
      const result = propertyId
        ? await req.input('propertyId', sql.NVarChar, propertyId).query(
            'SELECT id, property_id AS propertyId, label, bedrooms, bathrooms, available FROM dbo.units WHERE property_id = @propertyId',
          )
        : await req.query(
            'SELECT id, property_id AS propertyId, label, bedrooms, bathrooms, available FROM dbo.units',
          );
      return result.recordset.map((row) => ({ ...row, available: Boolean(row.available) }));
    },
    async getUnit(id) {
      const p = await pool();
      const result = await p
        .request()
        .input('id', sql.NVarChar, id)
        .query(
          'SELECT id, property_id AS propertyId, label, bedrooms, bathrooms, available FROM dbo.units WHERE id = @id',
        );
      const row = result.recordset[0] || null;
      return row ? { ...row, available: Boolean(row.available) } : null;
    },
    async updateUnit(id, patch) {
      const current = await this.getUnit(id);
      if (!current) throw new NotFoundError('Unit not found.');
      const available = patch.available != null ? Boolean(patch.available) : current.available;
      const p = await pool();
      await p
        .request()
        .input('id', sql.NVarChar, id)
        .input('available', sql.Bit, available ? 1 : 0)
        .query('UPDATE dbo.units SET available = @available WHERE id = @id');
      return { ...current, available };
    },
    async upsertPerson({ displayName, email = '', phone = '', autoCommunicationsEnabled }) {
      const contact = resolvePersonContact({ email, phone });
      const p = await pool();
      const existing = await p
        .request()
        .input('emailKey', sql.NVarChar, contact.emailKey)
        .query(`SELECT ${PEOPLE_SELECT} FROM dbo.people WHERE email_key = @emailKey`);
      if (existing.recordset[0]) {
        const current = mapPersonRow(existing.recordset[0]);
        const nextAuto =
          autoCommunicationsEnabled != null
            ? Boolean(autoCommunicationsEnabled)
            : current.autoCommunicationsEnabled;
        await p
          .request()
          .input('id', sql.NVarChar, current.id)
          .input('displayName', sql.NVarChar, displayName)
          .input('email', sql.NVarChar, contact.email || current.email || '')
          .input('phone', sql.NVarChar, contact.phone || current.phone || '')
          .input('autoCommunicationsEnabled', sql.Bit, nextAuto)
          .query(
            'UPDATE dbo.people SET display_name = @displayName, email = @email, phone = @phone, auto_communications_enabled = @autoCommunicationsEnabled WHERE id = @id',
          );
        return {
          ...current,
          displayName,
          email: contact.email || current.email || '',
          phone: contact.phone || current.phone || '',
          autoCommunicationsEnabled: nextAuto,
        };
      }
      const id = `person-${randomUUID()}`;
      const auto = Boolean(autoCommunicationsEnabled);
      await p
        .request()
        .input('id', sql.NVarChar, id)
        .input('displayName', sql.NVarChar, displayName)
        .input('email', sql.NVarChar, contact.email)
        .input('emailKey', sql.NVarChar, contact.emailKey)
        .input('phone', sql.NVarChar, contact.phone)
        .input('autoCommunicationsEnabled', sql.Bit, auto)
        .query(
          'INSERT INTO dbo.people (id, display_name, email, email_key, phone, auto_communications_enabled) VALUES (@id, @displayName, @email, @emailKey, @phone, @autoCommunicationsEnabled)',
        );
      return {
        id,
        displayName,
        email: contact.email,
        emailKey: contact.emailKey,
        phone: contact.phone,
        stripeCustomerId: '',
        autoCommunicationsEnabled: auto,
        emailConsentStatus: '',
        emailConsentValue: '',
        smsConsentStatus: '',
        smsConsentValue: '',
        manualCheckStatus: '',
      };
    },
    async listPeople() {
      const p = await pool();
      const result = await p.request().query(`SELECT ${PEOPLE_SELECT} FROM dbo.people`);
      return result.recordset.map(mapPersonRow);
    },
    async getPersonByEmail(email) {
      const p = await pool();
      const result = await p
        .request()
        .input('emailKey', sql.NVarChar, String(email || '').trim().toLowerCase())
        .query(`SELECT ${PEOPLE_SELECT} FROM dbo.people WHERE email_key = @emailKey`);
      return mapPersonRow(result.recordset[0]);
    },
    async getPerson(id) {
      const p = await pool();
      const result = await p
        .request()
        .input('id', sql.NVarChar, id)
        .query(`SELECT ${PEOPLE_SELECT} FROM dbo.people WHERE id = @id`);
      return mapPersonRow(result.recordset[0]);
    },
    async updatePerson(id, { displayName, email, phone, autoCommunicationsEnabled }) {
      const current = await this.getPerson(id);
      if (!current) throw new NotFoundError('Person not found.');
      const nextDisplayName = displayName != null ? String(displayName).trim() : current.displayName;
      const nextPhone = phone != null ? String(phone).trim() : current.phone;
      const nextAuto =
        autoCommunicationsEnabled != null
          ? Boolean(autoCommunicationsEnabled)
          : current.autoCommunicationsEnabled;
      let nextEmail = current.email;
      let nextEmailKey = current.emailKey;
      if (email != null) {
        nextEmailKey = String(email).trim().toLowerCase();
        if (!nextEmailKey) throw new ValidationError('email is required');
        const p = await pool();
        const conflict = await p
          .request()
          .input('emailKey', sql.NVarChar, nextEmailKey)
          .input('id', sql.NVarChar, id)
          .query('SELECT id FROM dbo.people WHERE email_key = @emailKey AND id <> @id');
        if (conflict.recordset[0]) throw new ConflictError('Another person already uses that email.');
        nextEmail = String(email).trim();
      }
      const p = await pool();
      await p
        .request()
        .input('id', sql.NVarChar, id)
        .input('displayName', sql.NVarChar, nextDisplayName)
        .input('email', sql.NVarChar, nextEmail)
        .input('emailKey', sql.NVarChar, nextEmailKey)
        .input('phone', sql.NVarChar, nextPhone)
        .input('autoCommunicationsEnabled', sql.Bit, nextAuto)
        .query(
          'UPDATE dbo.people SET display_name = @displayName, email = @email, email_key = @emailKey, phone = @phone, auto_communications_enabled = @autoCommunicationsEnabled WHERE id = @id',
        );
      return {
        ...current,
        displayName: nextDisplayName,
        email: nextEmail,
        emailKey: nextEmailKey,
        phone: nextPhone,
        autoCommunicationsEnabled: nextAuto,
      };
    },
    async updatePersonStripeCustomerId(id, stripeCustomerId) {
      const current = await this.getPerson(id);
      if (!current) throw new NotFoundError('Person not found.');
      const p = await pool();
      await p
        .request()
        .input('id', sql.NVarChar, id)
        .input('stripeCustomerId', sql.NVarChar, String(stripeCustomerId || '').trim())
        .query('UPDATE dbo.people SET stripe_customer_id = @stripeCustomerId WHERE id = @id');
      return { ...current, stripeCustomerId: String(stripeCustomerId || '').trim() };
    },
    async createApplication(input) {
      const row = normalizeApplication({ ...input, id: `app-${randomUUID()}`, status: 'submitted' });
      const p = await pool();
      await p
        .request()
        .input('id', sql.NVarChar, row.id)
        .input('propertySlug', sql.NVarChar, row.propertySlug)
        .input('fullName', sql.NVarChar, row.fullName)
        .input('email', sql.NVarChar, row.email)
        .input('phone', sql.NVarChar, row.phone)
        .input('desiredMoveIn', sql.Date, row.desiredMoveIn)
        .input('householdSize', sql.Int, row.householdSize)
        .input('notes', sql.NVarChar, row.notes)
        .input('status', sql.NVarChar, row.status)
        .query(
          `INSERT INTO dbo.applications (id, property_slug, full_name, email, phone, desired_move_in, household_size, notes, status)
           VALUES (@id, @propertySlug, @fullName, @email, @phone, @desiredMoveIn, @householdSize, @notes, @status)`,
        );
      return row;
    },
    async listApplications() {
      const p = await pool();
      const result = await p.request().query(`
        SELECT id, property_slug AS propertySlug, full_name AS fullName, email, phone,
               CONVERT(char(10), desired_move_in, 23) AS desiredMoveIn, household_size AS householdSize,
               notes, status, person_id AS personId, created_at AS createdAt
        FROM dbo.applications ORDER BY created_at DESC`);
      return result.recordset;
    },
    async getApplication(id) {
      const rows = await this.listApplications();
      return rows.find((row) => row.id === id) || null;
    },
    async updateApplicationStatus(id, status, extras = {}) {
      if (!APPLICATION_STATUSES.includes(status)) throw new ValidationError('Unknown application status.');
      const p = await pool();
      const result = await p
        .request()
        .input('id', sql.NVarChar, id)
        .input('status', sql.NVarChar, status)
        .input('personId', sql.NVarChar, extras.personId || null)
        .query('UPDATE dbo.applications SET status = @status, person_id = COALESCE(@personId, person_id) WHERE id = @id');
      if (!result.rowsAffected[0]) throw new NotFoundError('Application not found.');
      return this.getApplication(id);
    },
    async createLease(input) {
      const row = normalizeLease({ ...input, id: input.id || `lease-${randomUUID()}`, status: input.status || 'active' });
      const existing = await this.listLeases();
      assertUnitVacant(existing, row.unitId, row.id);
      const p = await pool();
      try {
        await p
          .request()
          .input('id', sql.NVarChar, row.id)
          .input('unitId', sql.NVarChar, row.unitId)
          .input('personId', sql.NVarChar, row.personId)
          .input('startDate', sql.Date, row.startDate)
          .input('endDate', sql.Date, row.endDate)
          .input('rentCents', sql.Int, row.rentCents)
          .input('status', sql.NVarChar, row.status)
          .input('termsJson', sql.NVarChar, JSON.stringify(row.terms || {}))
          .input('billingStartMonth', sql.Char(7), row.billingStartMonth || null)
          .query(
            `INSERT INTO dbo.leases (id, unit_id, person_id, start_date, end_date, rent_cents, status, terms_json, billing_start_month)
             VALUES (@id, @unitId, @personId, @startDate, @endDate, @rentCents, @status, @termsJson, @billingStartMonth)`,
          );
      } catch (err) {
        if (String(err.message || '').includes('ux_leases_one_active_unit')) {
          throw new ConflictError('That unit already has an active lease.');
        }
        throw err;
      }
      return row;
    },
    async updateLease(id, patch) {
      const existing = await this.getLease(id);
      if (!existing) throw new NotFoundError('Lease not found.');
      const row = normalizeLease({
        ...existing,
        ...patch,
        id,
        terms: { ...existing.terms, ...patch.terms },
      });
      const p = await pool();
      const result = await p
        .request()
        .input('id', sql.NVarChar, id)
        .input('startDate', sql.Date, row.startDate)
        .input('endDate', sql.Date, row.endDate)
        .input('rentCents', sql.Int, row.rentCents)
        .input('status', sql.NVarChar, row.status)
        .input('termsJson', sql.NVarChar, JSON.stringify(row.terms || {}))
        .input('billingStartMonth', sql.Char(7), row.billingStartMonth || null)
        .query(
          `UPDATE dbo.leases SET start_date = @startDate, end_date = @endDate, rent_cents = @rentCents,
           status = @status, terms_json = @termsJson, billing_start_month = @billingStartMonth WHERE id = @id`,
        );
      if (!result.rowsAffected[0]) throw new NotFoundError('Lease not found.');
      return row;
    },
    async listLeases() {
      const p = await pool();
      const result = await p.request().query(`
        SELECT id, unit_id AS unitId, person_id AS personId,
               CONVERT(char(10), start_date, 23) AS startDate,
               CONVERT(char(10), end_date, 23) AS endDate,
               rent_cents AS rentCents, status, terms_json AS termsJson,
               billing_start_month AS billingStartMonth
        FROM dbo.leases`);
      return result.recordset.map(({ termsJson, ...row }) => ({
        ...row,
        billingStartMonth: row.billingStartMonth || '',
        terms: parseJson(termsJson, {}),
      }));
    },
    async getLease(id) {
      const rows = await this.listLeases();
      return rows.find((row) => row.id === id) || null;
    },
    async getActiveLeaseForUnit(unitId) {
      const rows = await this.listLeases();
      return rows.find((row) => row.unitId === unitId && row.status === 'active') || null;
    },
    async getLeasesForPerson(personId) {
      const rows = await this.listLeases();
      return rows.filter((row) => row.personId === personId);
    },
    async createInvoice(input) {
      const p = await pool();
      return insertInvoice(() => p.request(), input);
    },
    async listInvoices() {
      const p = await pool();
      const result = await p.request().query(`
        SELECT id, lease_id AS leaseId,
               CONVERT(char(10), period_start, 23) AS periodStart,
               CONVERT(char(10), period_end, 23) AS periodEnd,
               amount_cents AS amountCents, paid_cents AS paidCents, status,
               billing_source AS billingSource, late_fee_cents AS lateFeeCents, late_fee_waived AS lateFeeWaived,
               stripe_invoice_id AS stripeInvoiceId,
               hosted_invoice_url AS hostedInvoiceUrl,
               receipt_url AS receiptUrl
        FROM dbo.invoices`);
      return result.recordset.map((row) => normalizeInvoice(row));
    },
    async getInvoice(id) {
      const rows = await this.listInvoices();
      return rows.find((row) => row.id === id) || null;
    },
    async getInvoiceByStripeId(stripeInvoiceId) {
      const rows = await this.listInvoices();
      return rows.find((row) => row.stripeInvoiceId === stripeInvoiceId) || null;
    },
    async updateInvoice(id, patch) {
      const current = await this.getInvoice(id);
      if (!current) throw new NotFoundError('Invoice not found.');
      const next = { ...current, ...patch };
      const p = await pool();
      await p
        .request()
        .input('id', sql.NVarChar, id)
        .input('status', sql.NVarChar, next.status)
        .input('amountCents', sql.Int, next.amountCents)
        .input('paidCents', sql.Int, Number(next.paidCents) || 0)
        .input('lateFeeCents', sql.Int, next.lateFeeCents ?? null)
        .input('lateFeeWaived', sql.Bit, next.lateFeeWaived ? 1 : 0)
        .input('stripeInvoiceId', sql.NVarChar, next.stripeInvoiceId || '')
        .input('hostedInvoiceUrl', sql.NVarChar, next.hostedInvoiceUrl || '')
        .input('receiptUrl', sql.NVarChar, next.receiptUrl || '')
        .query(
          `UPDATE dbo.invoices SET status = @status, amount_cents = @amountCents, paid_cents = @paidCents,
           late_fee_cents = @lateFeeCents, late_fee_waived = @lateFeeWaived, stripe_invoice_id = @stripeInvoiceId, hosted_invoice_url = @hostedInvoiceUrl, receipt_url = @receiptUrl
           WHERE id = @id`,
        );
      return next;
    },
    async createPaymentCheckout(input) {
      const p = await pool();
      await p
        .request()
        .input('id', sql.NVarChar, input.id)
        .input('leaseId', sql.NVarChar, input.leaseId)
        .input('personId', sql.NVarChar, input.personId)
        .input('amountCents', sql.Int, input.amountCents)
        .input('status', sql.NVarChar, input.status || 'open')
        .query(
          `INSERT INTO dbo.payment_checkouts (id, lease_id, person_id, amount_cents, status)
           VALUES (@id, @leaseId, @personId, @amountCents, @status)`,
        );
      return this.getPaymentCheckout(input.id);
    },
    async getPaymentCheckout(id) {
      const p = await pool();
      const result = await p.request().input('id', sql.NVarChar, id).query(
        `SELECT id, lease_id AS leaseId, person_id AS personId, amount_cents AS amountCents, status,
                stripe_payment_intent_id AS stripePaymentIntentId, unapplied_cents AS unappliedCents,
                created_at AS createdAt, updated_at AS updatedAt
         FROM dbo.payment_checkouts WHERE id = @id`,
      );
      return result.recordset[0] || null;
    },
    async listPaymentCheckouts(leaseId) {
      const p = await pool();
      const result = await p.request().input('leaseId', sql.NVarChar, leaseId).query(
        `SELECT id, lease_id AS leaseId, person_id AS personId, amount_cents AS amountCents, status,
                stripe_payment_intent_id AS stripePaymentIntentId, unapplied_cents AS unappliedCents,
                created_at AS createdAt, updated_at AS updatedAt
         FROM dbo.payment_checkouts WHERE lease_id = @leaseId`,
      );
      return result.recordset;
    },
    /** Conditional status change; returns the updated row, or null when the row was not in fromStatuses. */
    async transitionPaymentCheckout(id, fromStatuses, patch) {
      const p = await pool();
      const req = p
        .request()
        .input('id', sql.NVarChar, id)
        .input('status', sql.NVarChar, patch.status)
        .input('paymentIntentId', sql.NVarChar, patch.stripePaymentIntentId ?? null)
        .input('unappliedCents', sql.Int, patch.unappliedCents ?? null);
      const placeholders = fromStatuses.map((status, index) => {
        req.input(`from${index}`, sql.NVarChar, status);
        return `@from${index}`;
      });
      const result = await req.query(
        `UPDATE dbo.payment_checkouts
         SET status = @status,
             stripe_payment_intent_id = COALESCE(@paymentIntentId, stripe_payment_intent_id),
             unapplied_cents = COALESCE(@unappliedCents, unapplied_cents),
             updated_at = SYSUTCDATETIME()
         WHERE id = @id AND status IN (${placeholders.join(', ')})`,
      );
      if (!result.rowsAffected[0]) return null;
      return this.getPaymentCheckout(id);
    },
    async createPayment(input) {
      const p = await pool();
      if (input.stripeEventId) {
        const existing = await p
          .request()
          .input('stripeEventId', sql.NVarChar, input.stripeEventId)
          .query('SELECT id FROM dbo.payments WHERE stripe_event_id = @stripeEventId');
        if (existing.recordset[0]) {
          return { id: existing.recordset[0].id, ...input };
        }
      }
      const id = input.id || `pay-${randomUUID()}`;
      const createdAt = input.createdAt ? new Date(input.createdAt) : new Date();
      await p
        .request()
        .input('id', sql.NVarChar, id)
        .input('invoiceId', sql.NVarChar, input.invoiceId)
        .input('amountCents', sql.Int, input.amountCents)
        .input('stripeEventId', sql.NVarChar, input.stripeEventId || '')
        .input('stripePaymentIntentId', sql.NVarChar, input.stripePaymentIntentId || '')
        .input('receiptUrl', sql.NVarChar, input.receiptUrl || '')
        .input('source', sql.NVarChar, input.source || 'stripe')
        .input('method', sql.NVarChar, input.method || '')
        .input('notes', sql.NVarChar, input.notes || '')
        .input('recordedBy', sql.NVarChar, input.recordedBy || '')
        .input('createdAt', sql.DateTime2, createdAt)
        .query(
          `INSERT INTO dbo.payments (id, invoice_id, amount_cents, stripe_event_id, stripe_payment_intent_id, receipt_url,
             source, method, notes, recorded_by, created_at)
           VALUES (@id, @invoiceId, @amountCents, @stripeEventId, @stripePaymentIntentId, @receiptUrl,
             @source, @method, @notes, @recordedBy, @createdAt)`,
        );
      return { id, ...input, createdAt: createdAt.toISOString() };
    },
    async listPayments(invoiceId) {
      const p = await pool();
      const req = p.request();
      const result = invoiceId
        ? await req.input('invoiceId', sql.NVarChar, invoiceId).query(
            `SELECT id, invoice_id AS invoiceId, amount_cents AS amountCents, stripe_event_id AS stripeEventId,
                    stripe_payment_intent_id AS stripePaymentIntentId, receipt_url AS receiptUrl,
                    source, method, notes, recorded_by AS recordedBy, reversed_cents AS reversedCents, created_at AS createdAt
             FROM dbo.payments WHERE invoice_id = @invoiceId`,
          )
        : await req.query(
            `SELECT id, invoice_id AS invoiceId, amount_cents AS amountCents, stripe_event_id AS stripeEventId,
                    stripe_payment_intent_id AS stripePaymentIntentId, receipt_url AS receiptUrl,
                    source, method, notes, recorded_by AS recordedBy, reversed_cents AS reversedCents, created_at AS createdAt
             FROM dbo.payments`,
          );
      return result.recordset;
    },
    async getPaymentCheckoutByPaymentIntent(paymentIntentId) {
      const p = await pool();
      const result = await p
        .request()
        .input('paymentIntentId', sql.NVarChar, paymentIntentId)
        .query('SELECT TOP 1 id FROM dbo.payment_checkouts WHERE stripe_payment_intent_id = @paymentIntentId');
      return result.recordset[0] ? this.getPaymentCheckout(result.recordset[0].id) : null;
    },
    /** One correction: history row plus the invoice/payment change it describes, in one transaction. See ledger.js. */
    async recordLedgerChange({ adjustment, newInvoice, invoice, payment }) {
      const p = await pool();
      const tx = new sql.Transaction(p);
      await tx.begin();
      let row;
      let created = null;
      try {
        if (adjustment.stripeKey) {
          const existing = await tx
            .request()
            .input('stripeKey', sql.NVarChar, adjustment.stripeKey)
            .query('SELECT id FROM dbo.ledger_adjustments WITH (UPDLOCK, HOLDLOCK) WHERE stripe_key = @stripeKey');
          if (existing.recordset[0]) {
            await tx.rollback();
            return { duplicate: true, adjustment: { id: existing.recordset[0].id } };
          }
        }
        if (newInvoice) created = await insertInvoice(() => tx.request(), newInvoice);
        if (invoice) {
          const { patch, expected } = invoice;
          const result = await tx
            .request()
            .input('id', sql.NVarChar, invoice.id)
            .input('expectedAmount', sql.Int, expected.amountCents)
            .input('expectedPaid', sql.Int, expected.paidCents)
            .input('amountCents', sql.Int, patch.amountCents ?? null)
            .input('paidCents', sql.Int, patch.paidCents ?? null)
            .input('lateFeeCents', sql.Int, patch.lateFeeCents ?? null)
            .input('lateFeeWaived', sql.Bit, patch.lateFeeWaived ?? null)
            .input('status', sql.NVarChar, patch.status)
            .query(
              `UPDATE dbo.invoices SET amount_cents = COALESCE(@amountCents, amount_cents),
                 paid_cents = COALESCE(@paidCents, paid_cents), late_fee_cents = COALESCE(@lateFeeCents, late_fee_cents),
                 late_fee_waived = COALESCE(@lateFeeWaived, late_fee_waived), status = @status
               WHERE id = @id AND amount_cents = @expectedAmount AND paid_cents = @expectedPaid`,
            );
          if (!result.rowsAffected[0]) throw new ConflictError(LEDGER_CHANGED);
        }
        if (payment) {
          const result = await tx
            .request()
            .input('id', sql.NVarChar, payment.id)
            .input('expected', sql.Int, payment.expectedReversedCents)
            .input('reversedCents', sql.Int, payment.reversedCents)
            .query('UPDATE dbo.payments SET reversed_cents = @reversedCents WHERE id = @id AND reversed_cents = @expected');
          if (!result.rowsAffected[0]) throw new ConflictError(LEDGER_CHANGED);
        }
        row = normalizeAdjustment({ ...adjustment, invoiceId: created?.id || adjustment.invoiceId });
        await tx
          .request()
          .input('id', sql.NVarChar, row.id)
          .input('kind', sql.NVarChar, row.kind)
          .input('leaseId', sql.NVarChar, row.leaseId)
          .input('invoiceId', sql.NVarChar, row.invoiceId)
          .input('paymentId', sql.NVarChar, row.paymentId)
          .input('amountCents', sql.Int, row.amountCents)
          .input('reason', sql.NVarChar, row.reason)
          .input('recordedBy', sql.NVarChar, row.recordedBy)
          .input('paymentIntentId', sql.NVarChar, row.stripePaymentIntentId)
          .input('stripeKey', sql.NVarChar, row.stripeKey)
          .input('createdAt', sql.DateTime2, new Date(row.createdAt))
          .query(
            `INSERT INTO dbo.ledger_adjustments (id, kind, lease_id, invoice_id, payment_id, amount_cents, reason,
               recorded_by, stripe_payment_intent_id, stripe_key, created_at)
             VALUES (@id, @kind, @leaseId, @invoiceId, @paymentId, @amountCents, @reason,
               @recordedBy, @paymentIntentId, @stripeKey, @createdAt)`,
          );
        await tx.commit();
      } catch (err) {
        await tx.rollback().catch(() => {});
        throw err;
      }
      return {
        duplicate: false,
        adjustment: row,
        invoice: created || (invoice ? await this.getInvoice(invoice.id) : null),
        payment: payment ? (await this.listPayments()).find((entry) => entry.id === payment.id) : null,
      };
    },
    async listLedgerAdjustments({ leaseId, stripePaymentIntentId } = {}) {
      const p = await pool();
      const result = await p
        .request()
        .input('leaseId', sql.NVarChar, leaseId || null)
        .input('paymentIntentId', sql.NVarChar, stripePaymentIntentId || null)
        .query(
          `SELECT id, kind, lease_id AS leaseId, invoice_id AS invoiceId, payment_id AS paymentId,
                  amount_cents AS amountCents, reason, recorded_by AS recordedBy,
                  stripe_payment_intent_id AS stripePaymentIntentId, stripe_key AS stripeKey, created_at AS createdAt
           FROM dbo.ledger_adjustments
           WHERE (@leaseId IS NULL OR lease_id = @leaseId)
             AND (@paymentIntentId IS NULL OR stripe_payment_intent_id = @paymentIntentId)`,
        );
      return result.recordset.map((entry) => ({ ...entry, createdAt: entry.createdAt.toISOString() }));
    },
    async createServiceRequest(input) {
      const row = normalizeServiceRequest({
        ...input,
        id: input.id || `sr-${randomUUID()}`,
        status: input.status || 'open',
      });
      const p = await pool();
      await p
        .request()
        .input('id', sql.NVarChar, row.id)
        .input('personId', sql.NVarChar, row.personId)
        .input('unitId', sql.NVarChar, row.unitId)
        .input('title', sql.NVarChar, row.title)
        .input('details', sql.NVarChar, row.details)
        .input('status', sql.NVarChar, row.status)
        .query(
          `INSERT INTO dbo.service_requests (id, person_id, unit_id, title, details, status)
           VALUES (@id, @personId, @unitId, @title, @details, @status)`,
        );
      return row;
    },
    async listServiceRequests() {
      const p = await pool();
      const result = await p.request().query(`
        SELECT id, person_id AS personId, unit_id AS unitId, title, details, status, created_at AS createdAt
        FROM dbo.service_requests ORDER BY created_at DESC`);
      return result.recordset;
    },
    async getServiceRequest(id) {
      const rows = await this.listServiceRequests();
      return rows.find((row) => row.id === id) || null;
    },
    async updateServiceRequest(id, patch) {
      const current = await this.getServiceRequest(id);
      if (!current) throw new NotFoundError('Service request not found.');
      const next = { ...current, ...patch };
      const p = await pool();
      await p
        .request()
        .input('id', sql.NVarChar, id)
        .input('status', sql.NVarChar, next.status)
        .query('UPDATE dbo.service_requests SET status = @status WHERE id = @id');
      return next;
    },
    async getTenantCommunicationState(leaseId) {
      const p = await pool();
      const result = await p.request().input('leaseId', sql.NVarChar, leaseId).query(`
        SELECT lease_id AS leaseId,
               CONVERT(char(10), last_sent_date, 23) AS lastSentDate,
               last_message_type AS lastMessageType,
               CONVERT(char(10), last_invoice_notice_period, 23) AS lastInvoiceNoticePeriod,
               updated_at AS updatedAt
        FROM dbo.tenant_communication_state WHERE lease_id = @leaseId`);
      return result.recordset[0] || null;
    },
    async upsertTenantCommunicationState(leaseId, patch) {
      const p = await pool();
      const current = (await this.getTenantCommunicationState(leaseId)) || {
        leaseId,
        lastSentDate: '',
        lastMessageType: '',
        lastInvoiceNoticePeriod: '',
      };
      const next = { ...current, ...patch, leaseId };
      await p
        .request()
        .input('leaseId', sql.NVarChar, leaseId)
        .input('lastSentDate', sql.Date, next.lastSentDate || null)
        .input('lastMessageType', sql.NVarChar, next.lastMessageType || '')
        .input('lastInvoiceNoticePeriod', sql.Date, next.lastInvoiceNoticePeriod || null)
        .query(
          `MERGE dbo.tenant_communication_state AS t
           USING (SELECT @leaseId AS lease_id) AS s ON t.lease_id = s.lease_id
           WHEN MATCHED THEN UPDATE SET last_sent_date = @lastSentDate, last_message_type = @lastMessageType,
             last_invoice_notice_period = @lastInvoiceNoticePeriod, updated_at = SYSUTCDATETIME()
           WHEN NOT MATCHED THEN INSERT (lease_id, last_sent_date, last_message_type, last_invoice_notice_period)
             VALUES (@leaseId, @lastSentDate, @lastMessageType, @lastInvoiceNoticePeriod);`,
        );
      return next;
    },
    async getCommunicationLogForLeaseDate(leaseId, sentDate) {
      const p = await pool();
      const result = await p
        .request()
        .input('leaseId', sql.NVarChar, leaseId)
        .input('sentDate', sql.Date, sentDate)
        .query(
          `SELECT id, lease_id AS leaseId, message_type AS messageType,
                  CONVERT(char(10), sent_date, 23) AS sentDate,
                  recipient_email AS recipientEmail, recipient_phone AS recipientPhone,
                  email_sent AS emailSent, sms_sent AS smsSent, preview,
                  CONVERT(char(10), period_start, 23) AS periodStart,
                  created_at AS createdAt
           FROM dbo.communication_log WHERE lease_id = @leaseId AND sent_date = @sentDate`,
        );
      return result.recordset[0] || null;
    },
    async createCommunicationLog(input) {
      const p = await pool();
      const id = input.id || `comm-${randomUUID()}`;
      try {
        await p
          .request()
          .input('id', sql.NVarChar, id)
          .input('leaseId', sql.NVarChar, input.leaseId)
          .input('messageType', sql.NVarChar, input.messageType)
          .input('sentDate', sql.Date, input.sentDate)
          .input('recipientEmail', sql.NVarChar, input.recipientEmail || '')
          .input('recipientPhone', sql.NVarChar, input.recipientPhone || null)
          .input('emailSent', sql.Bit, input.emailSent ? 1 : 0)
          .input('smsSent', sql.Bit, input.smsSent ? 1 : 0)
          .input('preview', sql.Bit, input.preview ? 1 : 0)
          .input('periodStart', sql.Date, input.periodStart || null)
          .query(
            `INSERT INTO dbo.communication_log
              (id, lease_id, message_type, sent_date, recipient_email, recipient_phone, email_sent, sms_sent, preview, period_start)
             VALUES
              (@id, @leaseId, @messageType, @sentDate, @recipientEmail, @recipientPhone, @emailSent, @smsSent, @preview, @periodStart)`,
          );
      } catch (err) {
        if (String(err.message || '').includes('ux_comm_log_lease_sent_date')) {
          throw new ConflictError('A communication was already logged for that lease and date.');
        }
        throw err;
      }
      return { id, ...input };
    },
    async listCommunicationLog(leaseId) {
      const p = await pool();
      const result = leaseId
        ? await p.request().input('leaseId', sql.NVarChar, leaseId).query(
            `SELECT id, lease_id AS leaseId, message_type AS messageType,
                    CONVERT(char(10), sent_date, 23) AS sentDate,
                    recipient_email AS recipientEmail, recipient_phone AS recipientPhone,
                    email_sent AS emailSent, sms_sent AS smsSent, preview,
                    CONVERT(char(10), period_start, 23) AS periodStart,
                    created_at AS createdAt
             FROM dbo.communication_log WHERE lease_id = @leaseId ORDER BY sent_date DESC`,
          )
        : await p.request().query(
            `SELECT id, lease_id AS leaseId, message_type AS messageType,
                    CONVERT(char(10), sent_date, 23) AS sentDate,
                    recipient_email AS recipientEmail, recipient_phone AS recipientPhone,
                    email_sent AS emailSent, sms_sent AS smsSent, preview,
                    CONVERT(char(10), period_start, 23) AS periodStart,
                    created_at AS createdAt
             FROM dbo.communication_log ORDER BY sent_date DESC`,
          );
      return result.recordset;
    },
    async createConsentRequest({ personId, tokenHash, source, verifiedEmail = '', createdBy = '', expiresAt }) {
      const id = `consent-${randomUUID()}`;
      const p = await pool();
      await p
        .request()
        .input('id', sql.NVarChar, id)
        .input('personId', sql.NVarChar, personId)
        .input('tokenHash', sql.Char(64), tokenHash)
        .input('source', sql.NVarChar, source)
        .input('verifiedEmail', sql.NVarChar, verifiedEmail)
        .input('createdBy', sql.NVarChar, createdBy)
        .input('expiresAt', sql.DateTime2, expiresAt)
        .query(
          `INSERT INTO dbo.consent_requests (id, person_id, token_hash, source, verified_email, created_by, expires_at)
           VALUES (@id, @personId, @tokenHash, @source, @verifiedEmail, @createdBy, @expiresAt)`,
        );
      return { id, personId, source, verifiedEmail, createdBy, expiresAt };
    },
    async getConsentRequestByTokenHash(tokenHash) {
      const p = await pool();
      const result = await p.request().input('tokenHash', sql.Char(64), tokenHash).query(
        `SELECT id, person_id AS personId, source, verified_email AS verifiedEmail,
                created_by AS createdBy, expires_at AS expiresAt
         FROM dbo.consent_requests WHERE token_hash = @tokenHash`,
      );
      return result.recordset[0] || null;
    },
    /** Save a new code unless one went out too recently or the send limit is reached. Returns true when saved. */
    async reserveConsentCode({ requestId, channel, codeHash, sentTo, now, expiresAt, cooldownBefore, maxSends }) {
      const p = await pool();
      const req = () =>
        p
          .request()
          .input('requestId', sql.NVarChar, requestId)
          .input('channel', sql.NVarChar, channel)
          .input('codeHash', sql.Char(64), codeHash)
          .input('sentTo', sql.NVarChar, sentTo)
          .input('now', sql.DateTime2, now)
          .input('expiresAt', sql.DateTime2, expiresAt)
          .input('cooldownBefore', sql.DateTime2, cooldownBefore)
          .input('maxSends', sql.Int, maxSends);
      const updated = await req().query(
        `UPDATE dbo.consent_codes
         SET code_hash = @codeHash, sent_to = @sentTo, attempts = 0, sends = sends + 1,
             last_sent_at = @now, expires_at = @expiresAt
         WHERE request_id = @requestId AND channel = @channel
           AND sends < @maxSends AND last_sent_at <= @cooldownBefore`,
      );
      if (updated.rowsAffected[0]) return true;
      const inserted = await req().query(
        `INSERT INTO dbo.consent_codes (request_id, channel, code_hash, sent_to, last_sent_at, expires_at)
         SELECT @requestId, @channel, @codeHash, @sentTo, @now, @expiresAt
         WHERE NOT EXISTS (
           SELECT 1 FROM dbo.consent_codes WITH (UPDLOCK, HOLDLOCK)
           WHERE request_id = @requestId AND channel = @channel
         )`,
      );
      return Boolean(inserted.rowsAffected[0]);
    },
    async getConsentCode(requestId, channel) {
      const p = await pool();
      const result = await p
        .request()
        .input('requestId', sql.NVarChar, requestId)
        .input('channel', sql.NVarChar, channel)
        .query(
          `SELECT sent_to AS sentTo, attempts, sends, last_sent_at AS lastSentAt, expires_at AS expiresAt
           FROM dbo.consent_codes WHERE request_id = @requestId AND channel = @channel`,
        );
      return result.recordset[0] || null;
    },
    /** A code that never went out must not block the next try. */
    async releaseConsentCode(requestId, channel) {
      const p = await pool();
      await p
        .request()
        .input('requestId', sql.NVarChar, requestId)
        .input('channel', sql.NVarChar, channel)
        .query(
          `UPDATE dbo.consent_codes SET last_sent_at = '2000-01-01', expires_at = '2000-01-01'
           WHERE request_id = @requestId AND channel = @channel`,
        );
    },
    /** Count one guess atomically, then return the row to compare. Null when expired or out of guesses. */
    async takeConsentCodeAttempt({ requestId, channel, now, maxAttempts }) {
      const p = await pool();
      const result = await p
        .request()
        .input('requestId', sql.NVarChar, requestId)
        .input('channel', sql.NVarChar, channel)
        .input('now', sql.DateTime2, now)
        .input('maxAttempts', sql.Int, maxAttempts)
        .query(
          `UPDATE dbo.consent_codes SET attempts = attempts + 1
           OUTPUT inserted.code_hash AS codeHash, inserted.sent_to AS sentTo
           WHERE request_id = @requestId AND channel = @channel
             AND attempts < @maxAttempts AND expires_at > @now`,
        );
      return result.recordset[0] || null;
    },
    /** Write every decision, its audit row, and the master switch together. */
    async recordConsentDecisions({ personId, requestId, decisions, wordingVersion, now }) {
      const p = await pool();
      const tx = new sql.Transaction(p);
      await tx.begin();
      try {
        for (const row of decisions) {
          const columns =
            row.channel === 'sms'
              ? 'sms_consent_status = @status, sms_consent_value = @value'
              : 'email_consent_status = @status, email_consent_value = @value';
          if (row.channel !== 'manual') {
            await new sql.Request(tx)
              .input('id', sql.NVarChar, personId)
              .input('status', sql.NVarChar, row.decision)
              .input('value', sql.NVarChar, row.contactValue)
              .query(`UPDATE dbo.people SET ${columns} WHERE id = @id`);
          }
          await new sql.Request(tx)
            .input('id', sql.NVarChar, `consent-event-${randomUUID()}`)
            .input('personId', sql.NVarChar, personId)
            .input('requestId', sql.NVarChar, requestId)
            .input('channel', sql.NVarChar, row.channel)
            .input('decision', sql.NVarChar, row.decision)
            .input('contactValue', sql.NVarChar, row.contactValue)
            .input('verifiedBy', sql.NVarChar, row.verifiedBy)
            .input('wordingVersion', sql.NVarChar, wordingVersion)
            .input('wording', sql.NVarChar(sql.MAX), row.wording)
            .input('now', sql.DateTime2, now)
            .query(
              `INSERT INTO dbo.consent_events
                (id, person_id, request_id, channel, decision, contact_value, verified_by, wording_version, wording, created_at)
               VALUES
                (@id, @personId, @requestId, @channel, @decision, @contactValue, @verifiedBy, @wordingVersion, @wording, @now)`,
            );
        }
        const manualCheck = decisions.find((row) => row.channel === 'manual')?.decision || null;
        await new sql.Request(tx).input('id', sql.NVarChar, personId).input('manualCheck', sql.NVarChar, manualCheck).query(
          `UPDATE dbo.people SET manual_check_status = @manualCheck, auto_communications_enabled =
             CASE WHEN email_consent_status LIKE 'granted%' OR sms_consent_status LIKE 'granted%' THEN 1 ELSE 0 END
           WHERE id = @id`,
        );
        await new sql.Request(tx)
          .input('requestId', sql.NVarChar, requestId)
          .query('DELETE FROM dbo.consent_codes WHERE request_id = @requestId');
        await tx.commit();
      } catch (err) {
        await tx.rollback().catch(() => {});
        throw err;
      }
      return this.getPerson(personId);
    },
    async listOfficeUsers() {
      const p = await pool();
      const result = await p.request().query(`
        SELECT id, user_id AS userId, user_details AS userDetails, emails_json, roles_json,
               extra_permissions_json, denied_permissions_json, status
        FROM dbo.office_users`);
      return result.recordset.map((row) => ({
        id: row.id,
        userId: row.userId,
        userDetails: row.userDetails,
        emails: parseJson(row.emails_json, []),
        roles: parseJson(row.roles_json, []),
        extraPermissions: parseJson(row.extra_permissions_json, []),
        deniedPermissions: parseJson(row.denied_permissions_json, []),
        status: row.status,
      }));
    },
    async upsertOfficeUser(input) {
      const existing = (await this.listOfficeUsers()).find(
        (u) => String(u.userId).toLowerCase() === String(input.userId || '').toLowerCase(),
      );
      const row = {
        id: existing?.id || input.id || `ou-${randomUUID()}`,
        userId: input.userId,
        userDetails: input.userDetails || existing?.userDetails || '',
        emails: input.emails || existing?.emails || [],
        roles: input.roles || existing?.roles || [ROLE.PROPERTY_MANAGER],
        extraPermissions: input.extraPermissions || existing?.extraPermissions || [],
        deniedPermissions: input.deniedPermissions || existing?.deniedPermissions || [],
        status: input.status || existing?.status || 'active',
      };
      const p = await pool();
      await p
        .request()
        .input('id', sql.NVarChar, row.id)
        .input('userId', sql.NVarChar, row.userId)
        .input('userDetails', sql.NVarChar, row.userDetails)
        .input('emails', sql.NVarChar, JSON.stringify(row.emails))
        .input('roles', sql.NVarChar, JSON.stringify(row.roles))
        .input('extra', sql.NVarChar, JSON.stringify(row.extraPermissions))
        .input('denied', sql.NVarChar, JSON.stringify(row.deniedPermissions))
        .input('status', sql.NVarChar, row.status)
        .query(
          `MERGE dbo.office_users AS t
           USING (SELECT @id AS id) AS s ON t.id = s.id
           WHEN MATCHED THEN UPDATE SET user_id = @userId, user_details = @userDetails, emails_json = @emails,
             roles_json = @roles, extra_permissions_json = @extra, denied_permissions_json = @denied, status = @status
           WHEN NOT MATCHED THEN INSERT (id, user_id, user_details, emails_json, roles_json, extra_permissions_json, denied_permissions_json, status)
             VALUES (@id, @userId, @userDetails, @emails, @roles, @extra, @denied, @status);`,
        );
      return row;
    },
  };
}
