import { defaultTermsForUnit, normalizeLeaseTerms } from './leaseTerms.js';

/**
 * First day the site bills this lease. Months before it were billed elsewhere (QuickBooks), so they are
 * never charged, caught up, or counted as missing. Empty billingStartMonth = the lease start.
 */
export function billingStartDate(lease) {
  const month = String(lease?.billingStartMonth || '');
  const startDate = String(lease?.startDate || '');
  return month && `${month}-01` > startDate ? `${month}-01` : startDate;
}

function normalizeBillingStartMonth(value, endDate) {
  const month = String(value || '').trim();
  if (!month) return '';
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    const err = new Error('billingStartMonth must be YYYY-MM');
    err.name = 'ValidationError';
    throw err;
  }
  if (`${month}-01` > endDate) {
    const err = new Error('The first month billed here must be on or before the lease end date.');
    err.name = 'ValidationError';
    throw err;
  }
  return month;
}

export function normalizeLease(input) {
  const unitId = String(input.unitId || '').trim();
  const personId = String(input.personId || '').trim();
  const startDate = String(input.startDate || '').trim();
  const endDate = String(input.endDate || '').trim();
  const rentCents = Number(input.rentCents);
  if (!unitId || !personId) {
    const err = new Error('unitId and personId are required');
    err.name = 'ValidationError';
    throw err;
  }
  if (!startDate || !endDate) {
    const err = new Error('startDate and endDate are required');
    err.name = 'ValidationError';
    throw err;
  }
  if (!Number.isInteger(rentCents) || rentCents < 1) {
    const err = new Error('rentCents must be a positive integer');
    err.name = 'ValidationError';
    throw err;
  }
  const terms = input.terms
    ? normalizeLeaseTerms(input.terms)
    : defaultTermsForUnit(unitId, { rentCents, startDate, tenantNames: input.tenantNames });
  return {
    id: input.id,
    unitId,
    personId,
    startDate,
    endDate,
    rentCents,
    status: input.status || 'active',
    billingStartMonth: normalizeBillingStartMonth(input.billingStartMonth, endDate),
    terms,
  };
}

export function assertUnitVacant(leases, unitId, ignoreLeaseId) {
  const taken = (leases || []).find(
    (lease) => lease.unitId === unitId && lease.status === 'active' && lease.id !== ignoreLeaseId,
  );
  if (taken) {
    const err = new Error('That unit already has an active lease.');
    err.name = 'ConflictError';
    throw err;
  }
}

export function assertBillablePeriod(lease, periodEnd) {
  if (lease.billingStartMonth && periodEnd < billingStartDate(lease)) {
    const err = new Error(
      `This lease is billed here from ${lease.billingStartMonth}. Use the starting balance for anything owed from before then.`,
    );
    err.name = 'ValidationError';
    throw err;
  }
}
