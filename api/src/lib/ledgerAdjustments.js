import { randomUUID } from 'node:crypto';

export const LEDGER_CHANGED = 'This account changed while you were working. Reload and try again.';

export function normalizeAdjustment(input) {
  return {
    id: input.id || `adj-${randomUUID()}`,
    kind: input.kind,
    leaseId: input.leaseId,
    invoiceId: input.invoiceId || null,
    paymentId: input.paymentId || null,
    amountCents: Number(input.amountCents),
    reason: String(input.reason || '').slice(0, 500),
    recordedBy: String(input.recordedBy || ''),
    stripePaymentIntentId: input.stripePaymentIntentId || null,
    stripeKey: input.stripeKey || null,
    createdAt: input.createdAt || new Date().toISOString(),
  };
}
