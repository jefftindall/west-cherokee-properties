import { app } from '@azure/functions';
import { z } from 'zod';
import { newCorrelationId } from '../lib/auth.js';
import { failureResponse, htmlOk, jsonOk } from '../lib/httpErrors.js';
import { buildLeaseDocument } from '../lib/leaseDocument.js';
import { buildLegalDocument } from '../lib/legalDocuments.js';
import { defaultTermsForUnit, monthlyChargeCents, UNIT_LEASE_DEFAULTS } from '../lib/leaseTerms.js';
import { officeCaller, permissionGate } from '../lib/officeAccess.js';
import { PERMISSION } from '../lib/permissions.js';
import { approveApplication } from '../lib/applications.js';
import { OCCUPANT_RELATIONSHIPS, resolveLeaseHousehold } from '../lib/household.js';
import { createConsentLink, emailConsentRequest } from '../lib/consent.js';
import {
  adjustCharge,
  assertBillingStartCanChange,
  createOpeningBalance,
  reverseManualPayment,
  waiveLateFee,
} from '../lib/ledger.js';
import { assertBillablePeriod } from '../lib/leases.js';
import { getStore } from '../lib/store.js';
import { buildUnitDetail } from '../lib/unitDetail.js';
import { buildDashboard, buildRentRoll } from '../lib/unitHealth.js';
import { runInvoiceCatchUp } from '../lib/invoiceCatchUp.js';
import { previewCommunications, sendLeaseBalanceNotice, sendOneOffTenantCommunication } from '../lib/rentCommunications.js';
import { computeBalanceDue } from '../lib/unitDetail.js';
import {
  defaultPeriodForMonthInput,
  MANUAL_PAYMENT_METHODS,
  recordLeasePeriodPayment,
  recordManualPayment,
} from '../lib/payments.js';

const reasonSchema = z.string().trim().min(1, 'A reason is required.').max(500);
const billingStartMonthSchema = z.union([z.literal(''), z.string().regex(/^\d{4}-\d{2}$/)]);

const additionalOccupantSchema = z.object({
  name: z.string().trim().min(1).max(200),
  relationship: z.enum(OCCUPANT_RELATIONSHIPS),
});

const createPersonSchema = z
  .object({
    displayName: z.string().trim().min(1).max(200),
    email: z.string().trim().max(320).optional(),
    phone: z.string().trim().max(40).optional(),
    autoCommunicationsEnabled: z.boolean().optional(),
  })
  .refine((value) => Boolean(String(value.email || '').trim() || String(value.phone || '').trim()), {
    message: 'Email or phone is required.',
  });

async function createLeaseFromHousehold(store, body) {
  const { primary, householdTerms } = await resolveLeaseHousehold(store, {
    personId: body.personId,
    coTenantPersonIds: body.coTenantPersonIds || [],
    additionalOccupants: body.additionalOccupants || [],
  });
  const terms = defaultTermsForUnit(body.unitId, {
    ...body.terms,
    ...householdTerms,
    rentCents: body.rentCents,
    startDate: body.startDate,
    displayName: primary.displayName,
  });
  const lease = await store.createLease({ ...body, personId: primary.id, terms });
  return { lease, person: primary };
}

// SWA-linked Functions use authLevel 'anonymous' so Easy Auth can inject x-ms-client-principal.
// Office authorization is enforced in officeCaller / permissionGate, not by the Functions key.

function wrap(handler) {
  return async (request) => {
    const correlationId = newCorrelationId();
    try {
      return await handler(request, correlationId);
    } catch (err) {
      const failure = failureResponse(err, correlationId);
      return { status: failure.status, jsonBody: failure.jsonBody };
    }
  };
}

app.http('officeHealth', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/health',
  handler: wrap(async (request) => {
    const caller = await officeCaller(request);
    return jsonOk({ ok: true, email: caller.email });
  }),
});

app.http('officeDashboard', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/dashboard',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.LEASES_READ);
    const store = getStore();
    const [properties, units, leases, people, invoices] = await Promise.all([
      store.listProperties(),
      store.listUnits(),
      store.listLeases(),
      store.listPeople(),
      store.listInvoices(),
    ]);
    return jsonOk({
      ...buildDashboard({ properties, units, leases, people, invoices }),
      rentRoll: buildRentRoll({ leases, invoices }),
    });
  }),
});

app.http('officeUnitGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/units/{id}',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.LEASES_READ);
    const store = getStore();
    const unit = await store.getUnit(request.params.id);
    if (!unit) {
      const err = new Error('Unit not found.');
      err.name = 'NotFoundError';
      throw err;
    }
    const [properties, lease, people, invoices, payments, adjustments, serviceRequests] = await Promise.all([
      store.listProperties(),
      store.getActiveLeaseForUnit(unit.id),
      store.listPeople(),
      store.listInvoices(),
      store.listPayments(),
      store.listLedgerAdjustments(),
      store.listServiceRequests(),
    ]);
    const property = properties.find((row) => row.id === unit.propertyId) || null;
    const tenant = lease ? people.find((person) => person.id === lease.personId) || null : null;
    return jsonOk(
      buildUnitDetail({
        unit,
        property,
        lease,
        tenant,
        invoices,
        payments,
        adjustments,
        serviceRequests,
        unitDefaults: UNIT_LEASE_DEFAULTS[unit.id] || null,
      }),
    );
  }),
});

app.http('officeUnitPatch', {
  methods: ['PATCH'],
  authLevel: 'anonymous',
  route: 'office/units/{id}',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.LEASES_WRITE);
    const body = z
      .object({
        available: z.boolean(),
      })
      .parse(await request.json());
    const unit = await getStore().updateUnit(request.params.id, body);
    return jsonOk({ unit });
  }),
});

app.http('officeApplications', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/applications',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.APPLICATIONS_READ);
    return jsonOk({ applications: await getStore().listApplications() });
  }),
});

app.http('officeApplicationPatch', {
  methods: ['PATCH'],
  authLevel: 'anonymous',
  route: 'office/applications/{id}',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.APPLICATIONS_WRITE);
    const id = request.params.id;
    const body = await request.json();
    const status = String(body.status || '');
    const store = getStore();
    if (status === 'approved') {
      const units = await store.listUnits();
      const leases = await store.listLeases();
      const taken = new Set(leases.filter((l) => l.status === 'active').map((l) => l.unitId));
      const unit = units.find((u) => !taken.has(u.id));
      if (!unit) {
        const err = new Error('No vacant unit is available.');
        err.name = 'ConflictError';
        throw err;
      }
      const application = await store.getApplication(id);
      const start = application?.desiredMoveIn || new Date().toISOString().slice(0, 10);
      const end = `${Number(start.slice(0, 4)) + 1}${start.slice(4)}`;
      const result = await approveApplication(store, id, {
        unitId: body.unitId || unit.id,
        startDate: body.startDate || start,
        endDate: body.endDate || end,
        rentCents: Number(body.rentCents) || 125000,
      });
      return jsonOk(result);
    }
    const application = await store.updateApplicationStatus(id, status);
    return jsonOk({ application });
  }),
});

app.http('officePeople', {
  methods: ['GET', 'POST'],
  authLevel: 'anonymous',
  route: 'office/people',
  handler: wrap(async (request) => {
    if (request.method === 'GET') {
      await permissionGate(request, PERMISSION.PEOPLE_READ);
      return jsonOk({ people: await getStore().listPeople() });
    }
    await permissionGate(request, PERMISSION.PEOPLE_WRITE);
    const body = createPersonSchema.parse(await request.json());
    const person = await getStore().upsertPerson(body);
    return jsonOk({ person }, 201);
  }),
});

app.http('officePersonPatch', {
  methods: ['PATCH'],
  authLevel: 'anonymous',
  route: 'office/people/{id}',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.PEOPLE_WRITE);
    const body = z
      .object({
        displayName: z.string().trim().min(1).max(200).optional(),
        email: z.email().optional(),
        phone: z.string().trim().max(40).optional(),
        autoCommunicationsEnabled: z.boolean().optional(),
      })
      .parse(await request.json());
    const person = await getStore().updatePerson(request.params.id, body);
    return jsonOk({ person });
  }),
});

app.http('officePersonConsentPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'office/people/{id}/consent',
  handler: wrap(async (request) => {
    const caller = await permissionGate(request, PERMISSION.PEOPLE_WRITE);
    const body = z.object({ delivery: z.enum(['email', 'link']) }).parse(await request.json());
    const store = getStore();
    const person = await store.getPerson(request.params.id);
    if (!person) {
      const err = new Error('Person not found.');
      err.name = 'NotFoundError';
      throw err;
    }
    if (body.delivery === 'email') {
      return jsonOk(await emailConsentRequest(store, person, { createdBy: caller.email }), 201);
    }
    const { url, expiresAt } = await createConsentLink(store, person, { source: 'office', createdBy: caller.email });
    return jsonOk({ url, expiresAt }, 201);
  }),
});

app.http('officeLeasesGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/leases',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.LEASES_READ);
    const store = getStore();
    const [leases, units, people] = await Promise.all([store.listLeases(), store.listUnits(), store.listPeople()]);
    return jsonOk({ leases, units, people, unitDefaults: UNIT_LEASE_DEFAULTS });
  }),
});

app.http('officeLeasesPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'office/leases',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.LEASES_WRITE);
    const body = z
      .object({
        unitId: z.string().min(1),
        personId: z.string().min(1),
        startDate: z.string().min(8),
        endDate: z.string().min(8),
        rentCents: z.number().int().positive(),
        billingStartMonth: billingStartMonthSchema.optional(),
        status: z.enum(['active', 'ended']).optional(),
        coTenantPersonIds: z.array(z.string().min(1)).max(2).optional(),
        additionalOccupants: z.array(additionalOccupantSchema).max(10).optional(),
        terms: z
          .object({
            tenantNames: z.union([z.string(), z.array(z.string())]).optional(),
            authorizedOccupants: z.string().optional(),
            maxOccupants: z.number().int().min(1).max(12).optional(),
            securityDepositCents: z.number().int().positive().optional(),
            petCount: z.number().int().min(0).max(8).optional(),
            approvedPets: z.string().max(400).optional(),
            additionalProvisions: z.string().max(4000).optional(),
            landlordSignerName: z.string().max(200).optional(),
            effectiveDate: z.string().optional(),
          })
          .optional(),
      })
      .parse(await request.json());
    const store = getStore();
    const { lease } = await createLeaseFromHousehold(store, body);
    return jsonOk({ lease }, 201);
  }),
});

app.http('officeLeaseGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/leases/{id}',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.LEASES_READ);
    const store = getStore();
    const lease = await store.getLease(request.params.id);
    if (!lease) {
      const err = new Error('Lease not found.');
      err.name = 'NotFoundError';
      throw err;
    }
    const [person, unit] = await Promise.all([store.getPerson(lease.personId), store.getUnit(lease.unitId)]);
    return jsonOk({ lease, person, unit, unitDefaults: UNIT_LEASE_DEFAULTS[lease.unitId] || null });
  }),
});

app.http('officeLeasePatch', {
  methods: ['PATCH'],
  authLevel: 'anonymous',
  route: 'office/leases/{id}',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.LEASES_WRITE);
    const body = z
      .object({
        startDate: z.string().min(8).optional(),
        endDate: z.string().min(8).optional(),
        rentCents: z.number().int().positive().optional(),
        billingStartMonth: billingStartMonthSchema.optional(),
        status: z.enum(['active', 'ended']).optional(),
        terms: z
          .object({
            tenantNames: z.union([z.string(), z.array(z.string())]).optional(),
            authorizedOccupants: z.string().optional(),
            maxOccupants: z.number().int().min(1).max(12).optional(),
            securityDepositCents: z.number().int().positive().optional(),
            petCount: z.number().int().min(0).max(8).optional(),
            approvedPets: z.string().max(400).optional(),
            additionalProvisions: z.string().max(4000).optional(),
            landlordSignerName: z.string().max(200).optional(),
            effectiveDate: z.string().optional(),
          })
          .optional(),
      })
      .parse(await request.json());
    const store = getStore();
    const current = await store.getLease(request.params.id);
    if (current) await assertBillingStartCanChange(store, current, body.billingStartMonth);
    const lease = await store.updateLease(request.params.id, body);
    return jsonOk({ lease });
  }),
});

app.http('officeLeaseOpeningBalancePost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'office/leases/{id}/opening-balance',
  handler: wrap(async (request) => {
    const caller = await permissionGate(request, PERMISSION.INVOICES_WRITE);
    const body = z
      .object({ amountCents: z.number().int().positive(), reason: reasonSchema })
      .parse(await request.json());
    const result = await createOpeningBalance(getStore(), {
      leaseId: request.params.id,
      amountCents: body.amountCents,
      reason: body.reason,
      recordedBy: caller.email,
    });
    return jsonOk(result, 201);
  }),
});

app.http('officeLeaseDocument', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/leases/{id}/document',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.LEASES_READ);
    const store = getStore();
    const lease = await store.getLease(request.params.id);
    if (!lease) {
      const err = new Error('Lease not found.');
      err.name = 'NotFoundError';
      throw err;
    }
    const person = await store.getPerson(lease.personId);
    const document = buildLeaseDocument({ lease, person });
    const download = new URL(request.url).searchParams.get('download') === '1';
    return htmlOk(document.html, { filename: document.filename, download });
  }),
});

app.http('officeLegalDocument', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/leases/{id}/legal/{type}',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.LEASES_READ);
    const store = getStore();
    const lease = await store.getLease(request.params.id);
    if (!lease) {
      const err = new Error('Lease not found.');
      err.name = 'NotFoundError';
      throw err;
    }
    const person = await store.getPerson(lease.personId);
    const invoices = await store.listInvoices();
    const searchParams = new URL(request.url).searchParams;
    const document = buildLegalDocument({
      type: request.params.type,
      lease,
      person,
      invoices,
      searchParams,
    });
    const download = searchParams.get('download') === '1';
    return htmlOk(document.html, { filename: document.filename, download });
  }),
});

app.http('officePaymentsGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/payments',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.INVOICES_READ);
    const store = getStore();
    const [payments, invoices, leases, people, units] = await Promise.all([
      store.listPayments(),
      store.listInvoices(),
      store.listLeases(),
      store.listPeople(),
      store.listUnits(),
    ]);
    const invoiceById = new Map(invoices.map((row) => [row.id, row]));
    const leaseById = new Map(leases.map((row) => [row.id, row]));
    const personById = new Map(people.map((row) => [row.id, row]));
    const unitById = new Map(units.map((row) => [row.id, row]));
    const rows = payments
      .map((payment) => {
        const invoice = invoiceById.get(payment.invoiceId) || null;
        const lease = invoice ? leaseById.get(invoice.leaseId) || null : null;
        const person = lease ? personById.get(lease.personId) || null : null;
        const unit = lease ? unitById.get(lease.unitId) || null : null;
        return { payment, invoice, lease, person, unit };
      })
      .sort((a, b) => String(b.payment.createdAt).localeCompare(String(a.payment.createdAt)));
    return jsonOk({ payments: rows });
  }),
});

app.http('officePaymentsPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'office/payments',
  handler: wrap(async (request) => {
    const caller = await permissionGate(request, PERMISSION.INVOICES_WRITE);
    const body = z
      .object({
        invoiceId: z.string().min(1).optional(),
        leaseId: z.string().min(1).optional(),
        month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
        periodStart: z.string().min(8).optional(),
        periodEnd: z.string().min(8).optional(),
        method: z.enum(MANUAL_PAYMENT_METHODS),
        notes: z.string().trim().max(500).optional(),
        amountCents: z.number().int().positive().optional(),
        paidAt: z.string().min(8).optional(),
      })
      .refine((value) => Boolean(value.invoiceId || value.leaseId), {
        message: 'invoiceId or leaseId is required.',
      })
      .parse(await request.json());
    const store = getStore();

    if (body.invoiceId) {
      const invoice = await store.getInvoice(body.invoiceId);
      const result = await recordManualPayment(store, {
        invoice,
        amountCents: body.amountCents,
        method: body.method,
        notes: body.notes,
        recordedBy: caller.email,
        paidAt: body.paidAt,
      });
      return jsonOk(result, 201);
    }

    const lease = await store.getLease(body.leaseId);
    if (!lease) {
      const err = new Error('Lease not found.');
      err.name = 'NotFoundError';
      throw err;
    }
    const period = body.month
      ? defaultPeriodForMonthInput(body.month)
      : { periodStart: body.periodStart, periodEnd: body.periodEnd };
    if (!period.periodStart || !period.periodEnd) {
      const err = new Error('month or periodStart and periodEnd are required with leaseId.');
      err.name = 'ValidationError';
      throw err;
    }
    const result = await recordLeasePeriodPayment(store, {
      lease,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      method: body.method,
      notes: body.notes,
      recordedBy: caller.email,
      paidAt: body.paidAt,
      amountCents: body.amountCents,
    });
    return jsonOk(result, 201);
  }),
});

app.http('officePaymentReversePost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'office/payments/{id}/reverse',
  handler: wrap(async (request) => {
    const caller = await permissionGate(request, PERMISSION.INVOICES_WRITE);
    const body = z.object({ reason: reasonSchema }).parse(await request.json());
    const result = await reverseManualPayment(getStore(), {
      paymentId: request.params.id,
      reason: body.reason,
      recordedBy: caller.email,
    });
    return jsonOk(result, 201);
  }),
});

app.http('officeInvoiceAdjustPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'office/invoices/{id}/adjust',
  handler: wrap(async (request) => {
    const caller = await permissionGate(request, PERMISSION.INVOICES_WRITE);
    const body = z
      .object({ amountCents: z.number().int().min(0), reason: reasonSchema })
      .parse(await request.json());
    const result = await adjustCharge(getStore(), {
      invoiceId: request.params.id,
      amountCents: body.amountCents,
      reason: body.reason,
      recordedBy: caller.email,
    });
    return jsonOk(result, 201);
  }),
});

app.http('officeInvoiceWaiveLateFeePost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'office/invoices/{id}/waive-late-fee',
  handler: wrap(async (request) => {
    const caller = await permissionGate(request, PERMISSION.INVOICES_WRITE);
    const body = z.object({ reason: reasonSchema }).parse(await request.json());
    const result = await waiveLateFee(getStore(), {
      invoiceId: request.params.id,
      reason: body.reason,
      recordedBy: caller.email,
    });
    return jsonOk(result, 201);
  }),
});

app.http('officeInvoicesGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/invoices',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.INVOICES_READ);
    const store = getStore();
    const [invoices, leases, people, units, properties] = await Promise.all([
      store.listInvoices(),
      store.listLeases(),
      store.listPeople(),
      store.listUnits(),
      store.listProperties(),
    ]);
    const leaseById = new Map(leases.map((row) => [row.id, row]));
    const personById = new Map(people.map((row) => [row.id, row]));
    const unitById = new Map(units.map((row) => [row.id, row]));
    const propertyById = new Map(properties.map((row) => [row.id, row]));
    const rows = invoices
      .map((invoice) => {
        const lease = leaseById.get(invoice.leaseId) || null;
        const person = lease ? personById.get(lease.personId) || null : null;
        const unit = lease ? unitById.get(lease.unitId) || null : null;
        const property = unit ? propertyById.get(unit.propertyId) || null : null;
        return { invoice, lease, person, unit, property };
      })
      .sort((a, b) => {
        const byPeriod = String(b.invoice.periodStart).localeCompare(String(a.invoice.periodStart));
        if (byPeriod !== 0) return byPeriod;
        return String(a.invoice.id).localeCompare(String(b.invoice.id));
      });
    return jsonOk({ invoices: rows });
  }),
});

app.http('officeInvoicesPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'office/invoices',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.INVOICES_WRITE);
    const body = z
      .object({
        leaseId: z.string().min(1),
        periodStart: z.string().min(8),
        periodEnd: z.string().min(8),
        amountCents: z.number().int().positive().optional(),
        notify: z.boolean().optional(),
      })
      .parse(await request.json());
    const store = getStore();
    const lease = await store.getLease(body.leaseId);
    if (!lease) {
      const err = new Error('Lease not found.');
      err.name = 'NotFoundError';
      throw err;
    }
    assertBillablePeriod(lease, body.periodEnd);
    const invoice = await store.createInvoice({
      leaseId: lease.id,
      periodStart: body.periodStart,
      periodEnd: body.periodEnd,
      amountCents: body.amountCents ?? monthlyChargeCents(lease.rentCents, lease.terms?.petCount),
      billingSource: 'office',
    });

    let email = { skipped: true, reason: 'notify_disabled' };
    if (body.notify) {
      const [person, invoices] = await Promise.all([
        store.getPerson(lease.personId),
        store.listInvoices(),
      ]);
      const balanceDueCents = computeBalanceDue(lease, invoices);
      email = await sendOneOffTenantCommunication(store, {
        leaseId: lease.id,
        person,
        messageType: 'balance_notice',
        amountCents: balanceDueCents,
        periodStart: body.periodStart,
        env: process.env,
      });
    }

    return jsonOk({ invoice, email }, 201);
  }),
});

app.http('officeInvoicesCatchUpPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'office/invoices/catch-up',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.INVOICES_WRITE);
    const body = z
      .object({
        leaseId: z.string().min(1).optional(),
        dryRun: z.boolean().optional(),
        notify: z.boolean().optional(),
      })
      .parse(await request.json().catch(() => ({})));
    const result = await runInvoiceCatchUp(getStore(), {
      leaseId: body.leaseId || null,
      dryRun: Boolean(body.dryRun),
      notify: Boolean(body.notify),
      env: process.env,
    });
    return jsonOk(result, body.dryRun ? 200 : 201);
  }),
});

app.http('officeLeaseBalanceNoticePost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'office/leases/{id}/communications/balance-notice',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.INVOICES_WRITE);
    const result = await sendLeaseBalanceNotice(getStore(), request.params.id, {
      env: process.env,
    });
    return jsonOk(result, 201);
  }),
});

app.http('officeRequestsGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/service-requests',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.REQUESTS_READ);
    return jsonOk({ requests: await getStore().listServiceRequests() });
  }),
});

app.http('officeRequestPatch', {
  methods: ['PATCH'],
  authLevel: 'anonymous',
  route: 'office/service-requests/{id}',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.REQUESTS_WRITE);
    const body = await request.json();
    const requestRow = await getStore().updateServiceRequest(request.params.id, { status: body.status });
    return jsonOk({ request: requestRow });
  }),
});

app.http('officeAccess', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/access',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.USERS_READ);
    return jsonOk({ users: await getStore().listOfficeUsers() });
  }),
});

app.http('officeCommunicationsPreview', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'office/communications/preview',
  handler: wrap(async (request) => {
    await permissionGate(request, PERMISSION.INVOICES_READ);
    const url = new URL(request.url);
    const dateParam = url.searchParams.get('date');
    const now = dateParam ? new Date(`${dateParam}T17:00:00.000Z`) : new Date();
    return jsonOk(await previewCommunications(getStore(), now));
  }),
});
