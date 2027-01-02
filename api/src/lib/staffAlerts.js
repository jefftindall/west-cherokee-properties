import { sendStaffEmail } from './acsNotify.js';
import { formatMoney } from './leaseTerms.js';
import { sendStaffSms, sentConfigured } from './sentNotify.js';
import { smsTemplate } from './smsTemplates.js';

const HEADLINES = {
  refunded: 'Refund recorded',
  refund_failed: 'Refund failed',
  dispute_opened: 'Payment disputed',
  dispute_withdrawn: 'Disputed payment taken back',
  dispute_reinstated: 'Disputed payment returned',
  dispute_closed: 'Dispute closed',
};

const DETAILS = {
  refunded: 'The refund was taken off the payments on this account, so the balance due went up by that amount.',
  refund_failed: 'Stripe returned the money to us. The balance here still shows the refund. Pay the renter another way.',
  dispute_opened: 'Check the response deadline in Stripe. The balance changes only if Stripe takes the money back.',
  dispute_withdrawn: 'The payment was reversed here and the rent it covered is owed again.',
  dispute_reinstated: 'The payment was put back on this account.',
  dispute_closed: 'No action is needed here. The balance follows any money Stripe moves, and each move sends its own alert.',
};

/** A reversed bank payment arrives as a dispute that is already lost, so there is no deadline to respond to. */
const OPENED_LOST =
  'The bank reversed this payment and it cannot be contested. You will get another alert when Stripe takes the money back and the rent is owed again.';

export function buildPaymentAlert({ result, unit, person, siteUrl }) {
  const headline = HEADLINES[result.kind];
  if (!headline) return null;
  const amount = formatMoney(result.amountCents);
  const where = unit ? `Unit: ${unit.label} (${unit.id})` : '';
  const outcome = result.kind === 'dispute_closed' && result.outcome ? `Outcome: ${result.outcome}` : '';
  const unmatched = result.unmatchedCents
    ? `${formatMoney(result.unmatchedCents)} could not be matched to a payment here. Review this account by hand.`
    : '';
  const detail = result.kind === 'dispute_opened' && result.outcome === 'lost' ? OPENED_LOST : DETAILS[result.kind];
  const link = unit ? `${siteUrl}/office/unit?unitId=${encodeURIComponent(unit.id)}` : `${siteUrl}/office`;
  return {
    subject: `${headline}: ${amount}`,
    plainText: [headline, `Amount: ${amount}`, person ? `Renter: ${person.displayName}` : '', where, outcome, detail, unmatched, link]
      .filter(Boolean)
      .join('\n'),
    sms: smsTemplate('staff_payment_alert', {
      headline: unmatched ? `${headline} (needs review)` : headline,
      amount,
      reference: unit?.id || 'no unit found',
    }),
  };
}

/** Best effort: the ledger is already saved, so a failed alert must not make Stripe retry the event. */
export async function alertStaffOfPaymentChange(
  store,
  result,
  { env = process.env, sendEmail = sendStaffEmail, sendSms = sendStaffSms } = {},
) {
  if (!HEADLINES[result?.kind]) return { sent: false, errors: [] };
  const errors = [];
  let alert;
  try {
    const lease = result.leaseId ? await store.getLease(result.leaseId) : null;
    const [unit, person] = lease
      ? await Promise.all([store.getUnit(lease.unitId), store.getPerson(lease.personId)])
      : [null, null];
    const siteUrl = String(env.SITE_URL || 'https://westcherokee.com').replace(/\/+$/, '');
    alert = buildPaymentAlert({ result, unit, person, siteUrl });
  } catch (err) {
    return { sent: false, errors: [err instanceof Error ? err.name : 'unknown'] };
  }
  const sends = [sendEmail({ subject: alert.subject, plainText: alert.plainText, env })];
  if (sentConfigured(env)) sends.push(sendSms({ ...alert.sms, env }));
  const outcomes = await Promise.allSettled(sends);
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') errors.push(outcome.reason?.name || 'unknown');
  }
  return { sent: outcomes.some((outcome) => outcome.status === 'fulfilled'), errors };
}
