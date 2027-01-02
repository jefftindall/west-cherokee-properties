import { invoicePaidCents, invoiceRemainingCents, OPENING_BALANCE_SOURCE } from './invoices.js';
import { addDaysToIsoDate } from './rentBilling.js';
import { billingStartDate } from './leases.js';
import { formatMoney } from './leaseTerms.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';
import { invoiceHasLateFee, expectedMonthlyChargeCents, LATE_FEE_CENTS } from './unitHealth.js';

/**
 * Corrections to charges and payments. Every change goes through store.recordLedgerChange, which writes the
 * invoice, the payment, and a ledger_adjustments history row together or not at all.
 */
export const ADJUSTMENT_KIND = {
  PAYMENT_REVERSED: 'payment_reversed',
  REFUND: 'refund',
  DISPUTE_WITHDRAWN: 'dispute_withdrawn',
  DISPUTE_REINSTATED: 'dispute_reinstated',
  CHARGE_ADJUSTED: 'charge_adjusted',
  LATE_FEE_WAIVED: 'late_fee_waived',
  OPENING_BALANCE: 'opening_balance',
};

function requireReason(reason) {
  const text = String(reason || '').trim();
  if (!text) throw new ValidationError('A reason is required.');
  return text;
}

export function paymentRemainingCents(payment) {
  return Math.max(0, Number(payment?.amountCents || 0) - Number(payment?.reversedCents || 0));
}

function invoiceStatus(amountCents, paidCents) {
  return paidCents >= amountCents ? 'paid' : 'open';
}

/** Move `deltaCents` out of (negative) or back into (positive) an invoice through one of its payments. */
async function shiftPayment(store, { payment, invoice, deltaCents, adjustment }) {
  const paidCents = invoicePaidCents(invoice);
  const nextPaid = paidCents + deltaCents;
  return store.recordLedgerChange({
    adjustment: {
      ...adjustment,
      leaseId: invoice.leaseId,
      invoiceId: invoice.id,
      paymentId: payment.id,
      amountCents: Math.abs(deltaCents),
    },
    invoice: {
      id: invoice.id,
      expected: { amountCents: invoice.amountCents, paidCents: invoice.paidCents },
      patch: { paidCents: nextPaid, status: invoiceStatus(Number(invoice.amountCents), nextPaid) },
    },
    payment: {
      id: payment.id,
      expectedReversedCents: Number(payment.reversedCents || 0),
      reversedCents: Number(payment.reversedCents || 0) - deltaCents,
    },
  });
}

/** Staff reversal of a hand-recorded payment (bounced check, wrong tenant, wrong month). Always the full amount. */
export async function reverseManualPayment(store, { paymentId, reason, recordedBy }) {
  const text = requireReason(reason);
  const payment = (await store.listPayments()).find((row) => row.id === paymentId);
  if (!payment) throw new NotFoundError('Payment not found.');
  if (payment.source !== 'manual') {
    throw new ConflictError('Refund online payments in Stripe. The balance here updates when Stripe confirms the refund.');
  }
  const remaining = paymentRemainingCents(payment);
  if (remaining <= 0) throw new ConflictError('This payment is already reversed.');
  const invoice = await store.getInvoice(payment.invoiceId);
  return shiftPayment(store, {
    payment,
    invoice,
    deltaCents: -remaining,
    adjustment: { kind: ADJUSTMENT_KIND.PAYMENT_REVERSED, reason: text, recordedBy },
  });
}

/** Set a charge to the right amount. It cannot go below what has already been paid. */
export async function adjustCharge(store, { invoiceId, amountCents, reason, recordedBy }) {
  const text = requireReason(reason);
  const invoice = await store.getInvoice(invoiceId);
  if (!invoice) throw new NotFoundError('Invoice not found.');
  const next = Number(amountCents);
  if (!Number.isInteger(next) || next < 0) throw new ValidationError('Enter the corrected charge amount.');
  const current = Number(invoice.amountCents);
  if (next === current) throw new ValidationError('The charge is already that amount.');
  const paidCents = invoicePaidCents(invoice);
  if (next < paidCents) {
    throw new ValidationError(`${formatMoney(paidCents)} is already paid on this charge, so it cannot be lower than that.`);
  }
  const lease = await store.getLease(invoice.leaseId);
  return store.recordLedgerChange({
    adjustment: {
      kind: ADJUSTMENT_KIND.CHARGE_ADJUSTED,
      leaseId: invoice.leaseId,
      invoiceId: invoice.id,
      amountCents: next - current,
      reason: text,
      recordedBy,
    },
    invoice: {
      id: invoice.id,
      expected: { amountCents: invoice.amountCents, paidCents: invoice.paidCents },
      patch: {
        amountCents: next,
        // Pin the fee before the amount changes: older rows infer it from the amount.
        lateFeeCents: lateFeeOn(invoice, lease),
        status: invoiceStatus(next, paidCents),
      },
    },
  });
}

function lateFeeOn(invoice, lease) {
  if (invoice.lateFeeCents != null) return Number(invoice.lateFeeCents);
  return lease && invoiceHasLateFee(invoice, expectedMonthlyChargeCents(lease)) ? LATE_FEE_CENTS : 0;
}

/** Remove the late fee from an open charge, or stop one from being added. */
export async function waiveLateFee(store, { invoiceId, reason, recordedBy }) {
  const text = requireReason(reason);
  const invoice = await store.getInvoice(invoiceId);
  if (!invoice) throw new NotFoundError('Invoice not found.');
  if (invoice.lateFeeWaived) throw new ConflictError('The late fee on this charge is already waived.');
  if (invoice.status === 'paid') throw new ConflictError('This charge is already paid, including any late fee.');
  const fee = Math.min(lateFeeOn(invoice, await store.getLease(invoice.leaseId)), Number(invoice.amountCents));
  if (invoiceRemainingCents(invoice) < fee) {
    throw new ConflictError('Part of the late fee is already paid, so it cannot be waived.');
  }
  const amountCents = Number(invoice.amountCents) - fee;
  return store.recordLedgerChange({
    adjustment: {
      kind: ADJUSTMENT_KIND.LATE_FEE_WAIVED,
      leaseId: invoice.leaseId,
      invoiceId: invoice.id,
      amountCents: -fee,
      reason: text,
      recordedBy,
    },
    invoice: {
      id: invoice.id,
      expected: { amountCents: invoice.amountCents, paidCents: invoice.paidCents },
      patch: {
        amountCents,
        lateFeeCents: 0,
        lateFeeWaived: true,
        status: invoiceStatus(amountCents, invoicePaidCents(invoice)),
      },
    },
  });
}

/** One charge for everything owed from before the site took over billing. */
export async function createOpeningBalance(store, { leaseId, amountCents, reason, recordedBy }) {
  const text = requireReason(reason);
  const lease = await store.getLease(leaseId);
  if (!lease) throw new NotFoundError('Lease not found.');
  if (lease.status !== 'active') throw new ConflictError('An active lease is required.');
  if (!lease.billingStartMonth) {
    throw new ConflictError('Set the first month billed here on the lease before adding a starting balance.');
  }
  const invoices = await store.listInvoices();
  if (invoices.some((row) => row.leaseId === lease.id && row.billingSource === OPENING_BALANCE_SOURCE)) {
    throw new ConflictError('This lease already has a starting balance. Correct that charge instead.');
  }
  // Dated to the month before billing starts, so payments (oldest first) settle it before new rent.
  const periodEnd = addDaysToIsoDate(`${billingStartDate(lease).slice(0, 7)}-01`, -1);
  return store.recordLedgerChange({
    newInvoice: {
      leaseId: lease.id,
      periodStart: `${periodEnd.slice(0, 7)}-01`,
      periodEnd,
      amountCents,
      billingSource: OPENING_BALANCE_SOURCE,
    },
    adjustment: {
      kind: ADJUSTMENT_KIND.OPENING_BALANCE,
      leaseId: lease.id,
      amountCents,
      reason: text,
      recordedBy,
    },
  });
}

/** Changing the first billed month after a starting balance exists could bill the same months twice. */
export async function assertBillingStartCanChange(store, lease, nextMonth) {
  if (nextMonth == null || String(nextMonth) === String(lease.billingStartMonth || '')) return;
  const invoices = await store.listInvoices();
  if (invoices.some((row) => row.leaseId === lease.id && row.billingSource === OPENING_BALANCE_SOURCE)) {
    throw new ConflictError('This lease already has a starting balance, so the first month billed here cannot change.');
  }
}

async function stripePaymentContext(store, paymentIntentId) {
  const checkout = await store.getPaymentCheckoutByPaymentIntent(paymentIntentId);
  const payments = (await store.listPayments()).filter((row) => row.stripePaymentIntentId === paymentIntentId);
  if (!payments.length && !checkout) return null;
  const history = await store.listLedgerAdjustments({ stripePaymentIntentId: paymentIntentId });
  const invoices = new Map((await store.listInvoices()).map((row) => [row.id, row]));
  const leaseId = checkout?.leaseId || invoices.get(payments[0].invoiceId)?.leaseId;
  return { checkout, payments, history, invoices, leaseId };
}

const sum = (rows) => rows.reduce((total, row) => total + Number(row.amountCents), 0);

/**
 * Money from one online payment left our Stripe balance. Overpaid money that was never applied goes first,
 * then the newest month, so the oldest debts stay paid. Each step has its own key: a retried webhook
 * finishes the remaining steps and repeats none.
 */
async function withdrawStripePayment(store, context, { paymentIntentId, amountCents, kind, keyPrefix, reason }) {
  const { checkout, payments, history, invoices, leaseId } = context;
  const base = { kind, reason, recordedBy: 'stripe', stripePaymentIntentId: paymentIntentId, leaseId };
  let left = amountCents;

  const offLedger = history.filter((row) => !row.paymentId);
  const offLedgerOut = sum(offLedger.filter((row) => row.kind !== ADJUSTMENT_KIND.DISPUTE_REINSTATED));
  const offLedgerBack = sum(offLedger.filter((row) => row.kind === ADJUSTMENT_KIND.DISPUTE_REINSTATED));
  const unapplied = Math.max(0, Number(checkout?.unappliedCents || 0) - offLedgerOut + offLedgerBack);
  const fromUnapplied = Math.min(unapplied, left);
  if (fromUnapplied > 0) {
    await store.recordLedgerChange({
      adjustment: { ...base, amountCents: fromUnapplied, stripeKey: `${keyPrefix}:unapplied` },
    });
    left -= fromUnapplied;
  }

  const newestFirst = [...payments].sort((a, b) =>
    String(invoices.get(b.invoiceId)?.periodStart).localeCompare(String(invoices.get(a.invoiceId)?.periodStart)),
  );
  for (const payment of newestFirst) {
    const take = Math.min(left, paymentRemainingCents(payment));
    if (take <= 0) continue;
    await shiftPayment(store, {
      payment,
      invoice: invoices.get(payment.invoiceId),
      deltaCents: -take,
      adjustment: { ...base, stripeKey: `${keyPrefix}:${payment.id}` },
    });
    left -= take;
  }
  return left;
}

/** Stripe sends the running refund total for the charge, so only the part not yet recorded is taken out. */
async function applyRefund(store, charge, paymentIntentId) {
  const context = await stripePaymentContext(store, paymentIntentId);
  if (!context) return { applied: false, kind: 'unmatched' };
  const total = Number(charge.amount_refunded) || 0;
  const amountCents = total - sum(context.history.filter((row) => row.kind === ADJUSTMENT_KIND.REFUND));
  if (amountCents <= 0) return { applied: false, kind: 'duplicate' };
  const unmatchedCents = await withdrawStripePayment(store, context, {
    paymentIntentId,
    amountCents,
    kind: ADJUSTMENT_KIND.REFUND,
    keyPrefix: `refund:${charge.id}:${total}`,
    reason: 'Refunded in Stripe',
  });
  return { applied: true, kind: 'refunded', amountCents, unmatchedCents, leaseId: context.leaseId };
}

async function applyDisputeWithdrawn(store, dispute, paymentIntentId) {
  const context = await stripePaymentContext(store, paymentIntentId);
  if (!context) return { applied: false, kind: 'unmatched' };
  const keyPrefix = `dispute:${dispute.id}:withdrawn`;
  const done = sum(context.history.filter((row) => String(row.stripeKey).startsWith(`${keyPrefix}:`)));
  const amountCents = Number(dispute.amount) - done;
  if (amountCents <= 0) return { applied: false, kind: 'duplicate' };
  const unmatchedCents = await withdrawStripePayment(store, context, {
    paymentIntentId,
    amountCents,
    kind: ADJUSTMENT_KIND.DISPUTE_WITHDRAWN,
    keyPrefix,
    reason: `Payment disputed (${dispute.reason || 'no reason given'})`,
  });
  return { applied: true, kind: 'dispute_withdrawn', amountCents, unmatchedCents, leaseId: context.leaseId };
}

/** We won the dispute. Put back exactly what it took, unless the tenant has since paid that month another way. */
async function applyDisputeReinstated(store, dispute, paymentIntentId) {
  const context = await stripePaymentContext(store, paymentIntentId);
  if (!context) return { applied: false, kind: 'unmatched' };
  const { history, payments, invoices, leaseId } = context;
  const taken = history.filter((row) => String(row.stripeKey).startsWith(`dispute:${dispute.id}:withdrawn:`));
  if (!taken.length) {
    // Stripe does not guarantee event order. A non-2xx reply makes it retry after the withdrawal arrives.
    throw new ConflictError('The dispute withdrawal has not been recorded yet.');
  }
  const keyPrefix = `dispute:${dispute.id}:reinstated`;
  const returned = new Set(history.map((row) => row.stripeKey));
  const base = {
    kind: ADJUSTMENT_KIND.DISPUTE_REINSTATED,
    reason: 'Dispute won',
    recordedBy: 'stripe',
    stripePaymentIntentId: paymentIntentId,
    leaseId,
  };
  let amountCents = 0;
  let unmatchedCents = 0;
  for (const row of taken) {
    const stripeKey = `${keyPrefix}:${row.paymentId || 'unapplied'}`;
    const overKey = `${stripeKey}:over`;
    if (!row.paymentId) {
      if (returned.has(stripeKey)) continue;
      await store.recordLedgerChange({ adjustment: { ...base, amountCents: row.amountCents, stripeKey } });
      amountCents += Number(row.amountCents);
      continue;
    }
    const back = sum(history.filter((entry) => entry.stripeKey === stripeKey || entry.stripeKey === overKey));
    const due = Number(row.amountCents) - back;
    if (due <= 0) continue;
    const invoice = invoices.get(row.invoiceId);
    const fits = returned.has(stripeKey) ? 0 : Math.min(due, invoiceRemainingCents(invoice));
    if (fits > 0) {
      await shiftPayment(store, {
        payment: payments.find((entry) => entry.id === row.paymentId),
        invoice,
        deltaCents: fits,
        adjustment: { ...base, stripeKey },
      });
    }
    if (due > fits) {
      await store.recordLedgerChange({
        adjustment: { ...base, amountCents: due - fits, stripeKey: overKey, reason: 'Dispute won; month already paid' },
      });
      unmatchedCents += due - fits;
    }
    amountCents += due;
  }
  if (!amountCents) return { applied: false, kind: 'duplicate' };
  return { applied: true, kind: 'dispute_reinstated', amountCents, unmatchedCents, leaseId };
}

/** Events that need a person but do not move the balance. */
const NOTICE_KINDS = {
  'charge.dispute.created': 'dispute_opened',
  'charge.dispute.closed': 'dispute_closed',
  'refund.failed': 'refund_failed',
};

export function isStripeCorrectionEvent(event) {
  const type = String(event?.type || '');
  return type === 'charge.refunded' || type === 'refund.failed' || type.startsWith('charge.dispute.');
}

/**
 * Refunds and disputes. The balance follows the money: it changes when Stripe takes or returns funds, not when
 * a dispute is merely opened (an inquiry never moves money).
 */
export async function applyStripeCorrectionEvent(event, store) {
  const object = event.data.object;
  const intent = object.payment_intent;
  const paymentIntentId = typeof intent === 'string' ? intent : intent?.id || '';
  if (!paymentIntentId) return { applied: false, kind: 'unmatched' };
  if (event.type === 'charge.refunded') return applyRefund(store, object, paymentIntentId);
  if (event.type === 'charge.dispute.funds_withdrawn') return applyDisputeWithdrawn(store, object, paymentIntentId);
  if (event.type === 'charge.dispute.funds_reinstated') return applyDisputeReinstated(store, object, paymentIntentId);
  const kind = NOTICE_KINDS[event.type];
  if (!kind) return { applied: false, kind: 'ignored' };
  const context = await stripePaymentContext(store, paymentIntentId);
  if (!context) return { applied: false, kind: 'unmatched' };
  return { applied: false, kind, amountCents: Number(object.amount), leaseId: context.leaseId, outcome: object.status };
}
