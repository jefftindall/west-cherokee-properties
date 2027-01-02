import assert from 'node:assert/strict';
import test from 'node:test';
import { runInvoiceCatchUp } from './invoiceCatchUp.js';
import {
  adjustCharge,
  assertBillingStartCanChange,
  createOpeningBalance,
  reverseManualPayment,
  waiveLateFee,
} from './ledger.js';
import { recordLeasePeriodPayment, recordManualPayment } from './payments.js';
import { runRentInvoiceScheduler, runRentLateFeeScheduler } from './rentBilling.js';
import { lateFeeNotice } from './rentPayments.js';
import { alertStaffOfPaymentChange, buildPaymentAlert } from './staffAlerts.js';
import { createSqlStore } from './sqlStore.js';
import { createMemoryStore } from './store.js';
import { applyStripeLedgerEvent } from './stripeWebhook.js';
import { computeBalanceDue, computePaidThroughDate } from './unitDetail.js';
import { computeUnitHealth } from './unitHealth.js';

// Set TEST_SQL_CONNECTION_STRING to a throwaway SQL Server to run every case against the real store too.
const sqlUrl = process.env.TEST_SQL_CONNECTION_STRING;
const sqlStore = sqlUrl ? createSqlStore(sqlUrl) : null;
const STORES = [['memory', () => createMemoryStore()], ...(sqlStore ? [['sql', () => sqlStore]] : [])];
const RENT = 145000;
const UNIT = 'unit-124-w-cherokee-a';
let counter = 0;

test.after(async () => {
  if (sqlStore) (await import('mssql')).default.close();
});

function each(name, run) {
  for (const [kind, make] of STORES) {
    test(`${name} [${kind}]`, async () => {
      const store = make();
      const active = await store.getActiveLeaseForUnit(UNIT);
      if (active) await store.updateLease(active.id, { status: 'ended' });
      counter += 1;
      await run(store, `${kind}${Date.now()}${counter}`);
    });
  }
}

async function seedLease(store, tag, extra = {}) {
  const person = await store.upsertPerson({ displayName: 'Jordan', email: `jordan-${tag}@example.com` });
  const lease = await store.createLease({
    unitId: UNIT,
    personId: person.id,
    startDate: '2026-06-01',
    endDate: '2027-05-31',
    rentCents: RENT,
    ...extra,
  });
  return { person, lease };
}

const charge = (store, lease, month, extra = {}) =>
  store.createInvoice({
    leaseId: lease.id,
    periodStart: `${month}-01`,
    periodEnd: `${month}-28`,
    amountCents: RENT,
    ...extra,
  });

const balance = async (store, lease) => computeBalanceDue(lease, await store.listInvoices());

/** One online payment applied to the lease through the real webhook path. */
async function payOnline(store, { person, lease }, amountCents, tag) {
  const session = `cs_test_${tag}`.padEnd(66, 'x'); // real Checkout ids are this long
  const intent = `pi_${tag}`;
  await store.createPaymentCheckout({ id: session, leaseId: lease.id, personId: person.id, amountCents });
  await applyStripeLedgerEvent(
    {
      id: `evt_${tag}`,
      type: 'checkout.session.completed',
      data: { object: { id: session, metadata: { wcp_checkout: 'rent' }, payment_status: 'paid', payment_intent: intent } },
    },
    store,
  );
  return intent;
}

const disputeEvent = (type, intent, tag, amount) => ({
  id: `evt_${type}`,
  type: `charge.dispute.${type}`,
  data: { object: { id: `dp_${tag}`, payment_intent: intent, amount, reason: 'fraudulent', status: 'lost' } },
});
const refundEvent = (intent, tag, total) => ({
  id: 'evt_refund',
  type: 'charge.refunded',
  data: { object: { id: `ch_${tag}`, payment_intent: intent, amount_refunded: total } },
});

each('a disputed payment reopens the rent it paid, once, and comes back if we win', async (store, tag) => {
  const seeded = await seedLease(store, tag);
  const { lease } = seeded;
  const jan = await charge(store, lease, '2026-07');
  const feb = await charge(store, lease, '2026-08');
  const intent = await payOnline(store, seeded, RENT + 50000, tag);
  assert.equal(await balance(store, lease), RENT - 50000);

  const opened = await applyStripeLedgerEvent(disputeEvent('created', intent, tag, RENT + 50000), store);
  assert.equal(opened.kind, 'dispute_opened');
  assert.equal(await balance(store, lease), RENT - 50000, 'an opened dispute or inquiry moves nothing');

  // Reinstated before withdrawn: fail so Stripe retries later.
  await assert.rejects(applyStripeLedgerEvent(disputeEvent('funds_reinstated', intent, tag, RENT + 50000), store), {
    name: 'ConflictError',
  });

  const withdrawn = await applyStripeLedgerEvent(disputeEvent('funds_withdrawn', intent, tag, RENT + 50000), store);
  assert.equal(withdrawn.kind, 'dispute_withdrawn');
  assert.equal(withdrawn.unmatchedCents, 0);
  assert.equal(await balance(store, lease), RENT * 2);
  assert.equal((await store.getInvoice(jan.id)).status, 'open');

  const retry = await applyStripeLedgerEvent(disputeEvent('funds_withdrawn', intent, tag, RENT + 50000), store);
  assert.equal(retry.kind, 'duplicate');
  assert.equal(await balance(store, lease), RENT * 2);

  const won = await applyStripeLedgerEvent(disputeEvent('funds_reinstated', intent, tag, RENT + 50000), store);
  assert.equal(won.kind, 'dispute_reinstated');
  assert.equal(await balance(store, lease), RENT - 50000);
  assert.equal((await store.getInvoice(jan.id)).status, 'paid');
  assert.equal((await store.getInvoice(feb.id)).paidCents, 50000);
  const again = await applyStripeLedgerEvent(disputeEvent('funds_reinstated', intent, tag, RENT + 50000), store);
  assert.equal(again.kind, 'duplicate');
  assert.equal(await balance(store, lease), RENT - 50000);
});

each('a won dispute does not overpay a month the renter has already paid again', async (store, tag) => {
  const seeded = await seedLease(store, tag);
  const invoice = await charge(store, seeded.lease, '2026-07');
  const intent = await payOnline(store, seeded, RENT, tag);
  await applyStripeLedgerEvent(disputeEvent('funds_withdrawn', intent, tag, RENT), store);
  await recordManualPayment(store, { invoice: await store.getInvoice(invoice.id), method: 'check' });
  const won = await applyStripeLedgerEvent(disputeEvent('funds_reinstated', intent, tag, RENT), store);
  assert.equal(won.unmatchedCents, RENT);
  const after = await store.getInvoice(invoice.id);
  assert.equal(after.paidCents, RENT);
  assert.equal(after.status, 'paid');
  const again = await applyStripeLedgerEvent(disputeEvent('funds_reinstated', intent, tag, RENT), store);
  assert.equal(again.kind, 'duplicate');
});

each('partial refunds take out only the new part, newest month first', async (store, tag) => {
  const seeded = await seedLease(store, tag);
  const july = await charge(store, seeded.lease, '2026-07');
  const august = await charge(store, seeded.lease, '2026-08');
  const intent = await payOnline(store, seeded, RENT * 2, tag);
  await applyStripeLedgerEvent(refundEvent(intent, tag, 20000), store);
  await applyStripeLedgerEvent(refundEvent(intent, tag, 20000), store);
  assert.equal((await store.getInvoice(august.id)).paidCents, RENT - 20000);
  await applyStripeLedgerEvent(refundEvent(intent, tag, RENT + 30000), store);
  assert.equal((await store.getInvoice(august.id)).paidCents, 0);
  assert.equal((await store.getInvoice(july.id)).paidCents, RENT - 30000);
  // An older event delivered late changes nothing.
  assert.equal((await applyStripeLedgerEvent(refundEvent(intent, tag, 20000), store)).kind, 'duplicate');
  assert.equal(await balance(store, seeded.lease), RENT + 30000);
});

each('refunding an overpayment leaves paid rent alone', async (store, tag) => {
  const seeded = await seedLease(store, tag);
  await charge(store, seeded.lease, '2026-07');
  const intent = await payOnline(store, seeded, RENT + 10000, tag);
  await applyStripeLedgerEvent(refundEvent(intent, tag, 10000), store);
  assert.equal(await balance(store, seeded.lease), 0);
  const more = await applyStripeLedgerEvent(refundEvent(intent, tag, RENT + 15000), store);
  assert.equal(more.unmatchedCents, 5000, 'more than the payment is flagged for review');
  assert.equal(await balance(store, seeded.lease), RENT);
});

each('a retry after a partial failure finishes the rest without repeating', async (store, tag) => {
  const seeded = await seedLease(store, tag);
  await charge(store, seeded.lease, '2026-07');
  await charge(store, seeded.lease, '2026-08');
  const intent = await payOnline(store, seeded, RENT * 2, tag);
  let calls = 0;
  const flaky = Object.create(store, {
    recordLedgerChange: {
      value: (input) => {
        calls += 1;
        if (calls === 2) throw new Error('connection lost');
        return store.recordLedgerChange(input);
      },
    },
  });
  await assert.rejects(applyStripeLedgerEvent(disputeEvent('funds_withdrawn', intent, tag, RENT * 2), flaky));
  assert.equal(await balance(store, seeded.lease), RENT);
  await applyStripeLedgerEvent(disputeEvent('funds_withdrawn', intent, tag, RENT * 2), store);
  assert.equal(await balance(store, seeded.lease), RENT * 2);
});

each('two deliveries at the same moment count once', async (store, tag) => {
  const seeded = await seedLease(store, tag);
  await charge(store, seeded.lease, '2026-07');
  const intent = await payOnline(store, seeded, RENT, tag);
  const results = await Promise.allSettled([
    applyStripeLedgerEvent(disputeEvent('funds_withdrawn', intent, tag, RENT), store),
    applyStripeLedgerEvent(disputeEvent('funds_withdrawn', intent, tag, RENT), store),
  ]);
  assert.ok(results.some((row) => row.status === 'fulfilled'));
  assert.equal(await balance(store, seeded.lease), RENT);
  assert.equal((await store.listLedgerAdjustments({ leaseId: seeded.lease.id })).length, 1);
});

each('disputes on payments that are not ours are ignored', async (store, tag) => {
  const result = await applyStripeLedgerEvent(disputeEvent('funds_withdrawn', `pi_other_${tag}`, tag, RENT), store);
  assert.equal(result.kind, 'unmatched');
});

each('staff can reverse a bounced check once, with a reason', async (store, tag) => {
  const seeded = await seedLease(store, tag);
  const invoice = await charge(store, seeded.lease, '2026-07');
  const { payment } = await recordManualPayment(store, { invoice, method: 'check' });
  await assert.rejects(reverseManualPayment(store, { paymentId: payment.id, reason: ' ' }), { name: 'ValidationError' });
  const input = { paymentId: payment.id, reason: 'Check bounced', recordedBy: 'staff@example.com' };
  await reverseManualPayment(store, input);
  assert.equal(await balance(store, seeded.lease), RENT);
  await assert.rejects(reverseManualPayment(store, input), { name: 'ConflictError' });
  const [row] = await store.listLedgerAdjustments({ leaseId: seeded.lease.id });
  assert.equal(row.reason, 'Check bounced');
  assert.equal(row.recordedBy, 'staff@example.com');
  // The month can be paid again.
  await recordManualPayment(store, { invoice: await store.getInvoice(invoice.id), method: 'check' });
  assert.equal(await balance(store, seeded.lease), 0);

  await charge(store, seeded.lease, '2026-08');
  const intent = await payOnline(store, seeded, RENT, tag);
  const online = (await store.listPayments()).find((entry) => entry.stripePaymentIntentId === intent);
  await assert.rejects(reverseManualPayment(store, { paymentId: online.id, reason: 'x' }), { name: 'ConflictError' });
});

each('charges can be corrected down to what is paid, including to zero', async (store, tag) => {
  const { lease } = await seedLease(store, tag);
  const invoice = await charge(store, lease, '2026-07');
  await recordManualPayment(store, { invoice, method: 'check', amountCents: 50000 });
  await assert.rejects(adjustCharge(store, { invoiceId: invoice.id, amountCents: 40000, reason: 'x' }), {
    name: 'ValidationError',
  });
  await adjustCharge(store, { invoiceId: invoice.id, amountCents: 50000, reason: 'Agreed credit' });
  assert.equal((await store.getInvoice(invoice.id)).status, 'paid');
  await adjustCharge(store, { invoiceId: invoice.id, amountCents: 60000, reason: 'Credit was too large' });
  assert.equal(await balance(store, lease), 10000);

  const mistake = await charge(store, lease, '2026-08');
  await adjustCharge(store, { invoiceId: mistake.id, amountCents: 0, reason: 'Posted by mistake' });
  assert.equal((await store.getInvoice(mistake.id)).status, 'paid');
  assert.equal(await balance(store, lease), 10000);
});

each('a stale change is refused instead of overwriting a payment', async (store, tag) => {
  const { lease } = await seedLease(store, tag);
  const invoice = await charge(store, lease, '2026-07');
  const stale = Object.create(store, { getInvoice: { value: async () => invoice } });
  await recordManualPayment(store, { invoice, method: 'check', amountCents: 50000 });
  await assert.rejects(adjustCharge(stale, { invoiceId: invoice.id, amountCents: 100, reason: 'x' }), {
    name: 'ConflictError',
  });
  assert.equal((await store.getInvoice(invoice.id)).amountCents, RENT);
  assert.equal((await store.listLedgerAdjustments({ leaseId: lease.id })).length, 0);
});

each('the daily job adds one late fee to a custom amount and none after a waiver', async (store, tag) => {
  const { lease } = await seedLease(store, tag);
  const invoice = await store.createInvoice({
    leaseId: lease.id,
    periodStart: '2026-07-01',
    periodEnd: '2026-07-31',
    amountCents: 90000,
  });
  const day = (n) => new Date(`2026-07-${n}T15:00:00Z`);
  await runRentLateFeeScheduler(store, {}, day('06'));
  await runRentLateFeeScheduler(store, {}, day('07'));
  assert.equal((await store.getInvoice(invoice.id)).amountCents, 95000);
  await waiveLateFee(store, { invoiceId: invoice.id, reason: 'Courtesy' });
  await runRentLateFeeScheduler(store, {}, day('08'));
  assert.equal((await store.getInvoice(invoice.id)).amountCents, 90000);
  assert.equal(lateFeeNotice(lease, await store.listInvoices(), [], day('08'))?.status, 'current');
  await assert.rejects(waiveLateFee(store, { invoiceId: invoice.id, reason: 'again' }), { name: 'ConflictError' });
});

each('a lease moved from QuickBooks bills from its first month here, plus one starting balance', async (store, tag) => {
  const { lease: entered } = await seedLease(store, tag);
  await assert.rejects(createOpeningBalance(store, { leaseId: entered.id, amountCents: 1, reason: 'x' }), {
    name: 'ConflictError',
  });
  const lease = await store.updateLease(entered.id, { billingStartMonth: '2027-02' });
  assert.equal((await store.getLease(lease.id)).billingStartMonth, '2027-02');
  const jan10 = new Date('2027-01-10T15:00:00Z');
  const health = async (now) => computeUnitHealth({ lease, invoices: await store.listInvoices(), now });

  assert.equal(await health(jan10), 'green', 'months billed in QuickBooks are not missing here');
  const dry = await runInvoiceCatchUp(store, { leaseId: lease.id, dryRun: true, now: jan10 });
  assert.equal(dry.leases[0].wouldCreateCount, 0);
  await assert.rejects(
    recordLeasePeriodPayment(store, { lease, periodStart: '2027-01-01', periodEnd: '2027-01-31', method: 'check' }),
    { name: 'ValidationError' },
  );

  const { invoice } = await createOpeningBalance(store, { leaseId: lease.id, amountCents: 300000, reason: 'Agreed Jan 10' });
  assert.equal(invoice.periodStart, '2027-01-01');
  assert.equal(await health(jan10), 'red');
  await runRentLateFeeScheduler(store, {}, jan10);
  assert.equal(await balance(store, lease), 300000, 'no late fee on a starting balance');
  await assert.rejects(createOpeningBalance(store, { leaseId: lease.id, amountCents: 1, reason: 'x' }), {
    name: 'ConflictError',
  });
  await assert.rejects(assertBillingStartCanChange(store, lease, '2027-01'), { name: 'ConflictError' });
  await assertBillingStartCanChange(store, lease, '2027-02');

  await runRentInvoiceScheduler(store, {}, new Date('2027-01-22T13:00:00Z'));
  assert.equal(await balance(store, lease), 300000 + RENT);
  await adjustCharge(store, { invoiceId: invoice.id, amountCents: 0, reason: 'Settled outside' });
  assert.equal(await health(new Date('2027-01-25T13:00:00Z')), 'green', 'rent posted early is not late');
  assert.equal(computePaidThroughDate(lease, await store.listInvoices(), new Date('2027-02-10T15:00:00Z')), '2027-01-31');
});

test('staff alert goes out by email and text, and a failed alert never throws', async () => {
  const store = createMemoryStore();
  const { lease } = await seedLease(store, 'alert');
  const sent = [];
  const result = { kind: 'dispute_withdrawn', amountCents: RENT, unmatchedCents: 500, leaseId: lease.id };
  const env = { SENT_API_KEY: 'test', TEXTS_ENABLED: 'true', SITE_URL: 'https://example.com/' };
  const ok = await alertStaffOfPaymentChange(store, result, {
    env,
    sendEmail: async (row) => sent.push(row),
    sendSms: async (row) => sent.push(row),
  });
  assert.equal(ok.sent, true);
  assert.match(sent[0].plainText, /Jordan[\s\S]*\$5\.00 could not be matched/);
  assert.equal(sent[1].template, 'wcp_staff_payment_alert');
  assert.deepEqual(sent[1].parameters, {
    headline: 'Disputed payment taken back (needs review)',
    amount: '$1,450.00',
    reference: 'unit-124-w-cherokee-a',
  });
  const failed = await alertStaffOfPaymentChange(store, result, {
    env,
    sendEmail: async () => Promise.reject(new Error('down')),
    sendSms: async () => Promise.reject(new Error('down')),
  });
  assert.deepEqual([failed.sent, failed.errors.length], [false, 2]);
  assert.equal((await alertStaffOfPaymentChange(store, { kind: 'duplicate' })).sent, false);
});

test('a dispute that opens already lost does not ask staff to respond', () => {
  const alert = (outcome) =>
    buildPaymentAlert({ result: { kind: 'dispute_opened', amountCents: RENT, outcome }, siteUrl: 'https://example.com' });
  assert.match(alert('needs_response').plainText, /response deadline/);
  assert.doesNotMatch(alert('lost').plainText, /deadline/);
  assert.match(alert('lost').plainText, /cannot be contested/);
});
