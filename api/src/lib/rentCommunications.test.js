import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryStore } from './store.js';
import {
  buildCommunicationMessage,
  buildCommunicationSms,
  MESSAGE_TYPES,
  previewCommunications,
  runRentCommunicationScheduler,
  selectCommunicationForLease,
  sendLeaseBalanceNotice,
} from './rentCommunications.js';
import { SMS_TEMPLATES } from './smsTemplates.js';
import { parseInvoiceIdsFromMetadata, rentCommunicationsEnabled } from './stripeWebhook.js';

async function grant(store, personId, pairs) {
  await store.recordConsentDecisions({
    personId,
    requestId: 'test',
    decisions: pairs.map(([channel, contactValue]) => ({ channel, contactValue, decision: 'granted' })),
  });
}

test('selectCommunicationForLease picks due_reminder on the 1st', () => {
  const lease = { id: 'lease-1', status: 'active', rentCents: 100000, terms: {} };
  const invoices = [
    { id: 'inv-1', leaseId: 'lease-1', periodStart: '2026-08-01', periodEnd: '2026-08-31', amountCents: 100000, status: 'open' },
  ];
  const selected = selectCommunicationForLease({
    lease,
    invoices,
    commState: null,
    now: new Date('2026-08-01T17:00:00.000Z'),
  });
  assert.equal(selected?.messageType, 'due_reminder');
});

test('selectCommunicationForLease picks grace_warning during grace', () => {
  const lease = { id: 'lease-1', status: 'active', rentCents: 100000, terms: {} };
  const invoices = [
    { id: 'inv-1', leaseId: 'lease-1', periodStart: '2026-08-01', periodEnd: '2026-08-31', amountCents: 100000, status: 'open' },
  ];
  const selected = selectCommunicationForLease({
    lease,
    invoices,
    commState: null,
    now: new Date('2026-08-03T17:00:00.000Z'),
  });
  assert.equal(selected?.messageType, 'grace_warning');
});

test('selectCommunicationForLease picks balance_overdue after grace with late fee', () => {
  const lease = { id: 'lease-1', status: 'active', rentCents: 100000, terms: {} };
  const invoices = [
    { id: 'inv-1', leaseId: 'lease-1', periodStart: '2026-08-01', periodEnd: '2026-08-31', amountCents: 105000, status: 'open' },
  ];
  const selected = selectCommunicationForLease({
    lease,
    invoices,
    commState: null,
    now: new Date('2026-08-06T17:00:00.000Z'),
  });
  assert.equal(selected?.messageType, 'balance_overdue');
});

test('previewCommunications lists eligible messages without sending', async () => {
  const store = createMemoryStore();
  const person = await store.upsertPerson({
    displayName: 'Jordan',
    email: 'jordan@example.com',
  });
  await grant(store, person.id, [['email', 'jordan@example.com']]);
  const lease = await store.createLease({
    unitId: 'unit-124-w-cherokee-a',
    personId: person.id,
    startDate: '2026-01-01',
    endDate: '2027-01-01',
    rentCents: 145000,
  });
  await store.createInvoice({
    leaseId: lease.id,
    periodStart: '2026-08-01',
    periodEnd: '2026-08-31',
    amountCents: 145000,
  });
  const preview = await previewCommunications(store, new Date('2026-08-01T17:00:00.000Z'));
  assert.equal(preview.messages.length, 1);
  assert.equal(preview.messages[0].messageType, 'due_reminder');
  assert.equal(preview.messages[0].skippedReason, null);
});

test('previewCommunications marks no_consent when auto communications are off', async () => {
  const store = createMemoryStore();
  const person = await store.upsertPerson({ displayName: 'Jordan', email: 'jordan@example.com' });
  const lease = await store.createLease({
    unitId: 'unit-124-w-cherokee-a',
    personId: person.id,
    startDate: '2026-01-01',
    endDate: '2027-01-01',
    rentCents: 145000,
  });
  await store.createInvoice({
    leaseId: lease.id,
    periodStart: '2026-08-01',
    periodEnd: '2026-08-31',
    amountCents: 145000,
  });
  const preview = await previewCommunications(store, new Date('2026-08-01T17:00:00.000Z'));
  assert.equal(preview.messages.length, 1);
  assert.equal(preview.messages[0].skippedReason, 'no_consent');
  assert.equal(preview.messages[0].autoCommunicationsEnabled, false);
});

test('buildCommunicationMessage includes tenant name, portal link, and late-fee policy', () => {
  const content = buildCommunicationMessage({
    messageType: 'due_reminder',
    person: { displayName: 'Jordan' },
    period: { periodStart: '2026-08-01' },
    amountCents: 145000,
    payUrl: 'https://westcherokee.example/portal/invoices',
  });
  assert.match(content.plainText, /Jordan/);
  assert.match(content.subject, /Rent due today/);
  assert.match(content.plainText, /https:\/\/westcherokee\.example\/portal\/invoices/);
  assert.match(content.plainText, /end of the 4th, a \$50\.00 late fee/);
  assert.match(content.plainText, /partial payments \(minimum \$100\.00\)/);
});

test('selectCommunicationForLease still offers invoice_notice within lookback', () => {
  const lease = { id: 'lease-1', status: 'active', rentCents: 100000, terms: {} };
  const invoices = [
    {
      id: 'inv-1',
      leaseId: 'lease-1',
      periodStart: '2026-02-01',
      periodEnd: '2026-02-28',
      amountCents: 100000,
      status: 'open',
    },
  ];
  const selected = selectCommunicationForLease({
    lease,
    invoices,
    commState: null,
    now: new Date('2026-01-25T17:00:00.000Z'),
  });
  assert.equal(selected?.messageType, 'invoice_notice');
  assert.equal(selected?.period.periodStart, '2026-02-01');
});

test('reminders use the remaining balance after a partial payment', () => {
  const selected = selectCommunicationForLease({
    lease: { id: 'lease-1', status: 'active', rentCents: 100000, terms: {} },
    invoices: [
      { id: 'inv-1', leaseId: 'lease-1', periodStart: '2026-08-01', periodEnd: '2026-08-31', amountCents: 100000, paidCents: 40000, status: 'open' },
    ],
    commState: null,
    now: new Date('2026-08-03T17:00:00.000Z'),
  });
  assert.equal(selected.messageType, 'grace_warning');
  assert.equal(selected.amountCents, 60000);
});

test('parseInvoiceIdsFromMetadata reads bundled invoice ids', () => {
  assert.deepEqual(parseInvoiceIdsFromMetadata({ wcp_invoice_ids: 'inv-1,inv-2' }), ['inv-1', 'inv-2']);
});

test('rentCommunicationsEnabled reads env flag', () => {
  assert.equal(rentCommunicationsEnabled({ RENT_COMMUNICATIONS_ENABLED: 'true' }), true);
  assert.equal(rentCommunicationsEnabled({ RENT_COMMUNICATIONS_ENABLED: 'false' }), false);
});

test('runRentCommunicationScheduler skips renters without consent', async () => {
  const store = createMemoryStore();
  const person = await store.upsertPerson({ displayName: 'Jordan', email: 'jordan@example.com' });
  const lease = await store.createLease({
    unitId: 'unit-124-w-cherokee-a',
    personId: person.id,
    startDate: '2026-01-01',
    endDate: '2027-01-01',
    rentCents: 145000,
  });
  await store.createInvoice({
    leaseId: lease.id,
    periodStart: '2026-08-01',
    periodEnd: '2026-08-31',
    amountCents: 145000,
  });
  const result = await runRentCommunicationScheduler(
    store,
    { RENT_COMMUNICATIONS_ENABLED: 'true' },
    new Date('2026-08-01T17:00:00.000Z'),
  );
  assert.equal(result.sent, 0);
  assert.equal(result.skippedNoConsent, 1);
});

test('sendLeaseBalanceNotice rejects when tenant has no reachable channel', async () => {
  const store = createMemoryStore();
  const person = await store.upsertPerson({ displayName: 'Jordan', phone: '4045550100' });
  const lease = await store.createLease({
    unitId: 'unit-124-w-cherokee-a',
    personId: person.id,
    startDate: '2026-01-01',
    endDate: '2027-01-01',
    rentCents: 145000,
  });
  await assert.rejects(
    () =>
      sendLeaseBalanceNotice(store, lease.id, {
        env: {},
        now: new Date('2026-08-01T17:00:00.000Z'),
      }),
    /no email or phone/,
  );
});

test('buildCommunicationSms fills an approved template for every message type', () => {
  for (const messageType of MESSAGE_TYPES) {
    const sms = buildCommunicationSms({
      messageType,
      person: { displayName: 'Jordan' },
      period: { periodStart: '2026-08-01' },
      amountCents: 145000,
    });
    assert.equal(sms.template, SMS_TEMPLATES[messageType].slug);
    assert.equal(sms.parameters.name, 'Jordan');
    assert.equal(sms.parameters.balance, '$1,450.00');
  }
});

test('grace warning text names the last day to pay', () => {
  const sms = buildCommunicationSms({
    messageType: 'grace_warning',
    person: { displayName: 'Jordan' },
    period: { periodStart: '2026-08-01' },
    amountCents: 145000,
  });
  assert.equal(sms.parameters.deadline, 'August 4');
  assert.equal(sms.parameters.late_fee, '$50.00');
});

test('previewCommunications includes phone and smsEligible', async () => {
  const store = createMemoryStore();
  const person = await store.upsertPerson({
    displayName: 'Jordan',
    email: 'jordan@example.com',
    phone: '4045550100',
  });
  await grant(store, person.id, [['sms', '+14045550100']]);
  const lease = await store.createLease({
    unitId: 'unit-124-w-cherokee-a',
    personId: person.id,
    startDate: '2026-01-01',
    endDate: '2027-01-01',
    rentCents: 145000,
  });
  await store.createInvoice({
    leaseId: lease.id,
    periodStart: '2026-08-01',
    periodEnd: '2026-08-31',
    amountCents: 145000,
  });
  const preview = await previewCommunications(store, new Date('2026-08-01T17:00:00.000Z'));
  assert.equal(preview.messages[0].phone, '+14045550100');
  assert.equal(preview.messages[0].smsEligible, false);
  assert.equal(preview.messages[0].email, '', 'email was not confirmed, so it is not used');
});

test('sendLeaseBalanceNotice rejects when already sent today', async () => {
  const store = createMemoryStore();
  const person = await store.upsertPerson({ displayName: 'Jordan', email: 'jordan@example.com' });
  const lease = await store.createLease({
    unitId: 'unit-124-w-cherokee-a',
    personId: person.id,
    startDate: '2026-01-01',
    endDate: '2027-01-01',
    rentCents: 145000,
  });
  await store.createCommunicationLog({
    leaseId: lease.id,
    messageType: 'due_reminder',
    sentDate: '2026-08-01',
    recipientEmail: person.email,
    preview: false,
  });
  await assert.rejects(
    () =>
      sendLeaseBalanceNotice(store, lease.id, {
        env: {
          ACS_CONNECTION_STRING: 'endpoint=https://example.communication.azure.com/;accesskey=dGVzdA==',
          ACS_EMAIL_SENDER: 'donotreply@example.com',
        },
        now: new Date('2026-08-01T17:00:00.000Z'),
      }),
    /already sent/,
  );
});

test('buildCommunicationMessage balance_notice includes balance and portal link', () => {
  const content = buildCommunicationMessage({
    messageType: 'balance_notice',
    person: { displayName: 'Jordan' },
    period: { periodStart: '2026-08-01' },
    amountCents: 145000,
    payUrl: 'https://westcherokee.example/portal/invoices',
  });
  assert.match(content.subject, /balance statement/i);
  assert.match(content.plainText, /\$1,450\.00/);
  assert.match(content.plainText, /https:\/\/westcherokee\.example\/portal\/invoices/);
});

test('preview messages never count as already sent once messages go live', async () => {
  const store = createMemoryStore();
  const person = await store.upsertPerson({ displayName: 'Jordan', email: 'jordan@example.com' });
  await grant(store, person.id, [['email', 'jordan@example.com']]);
  const lease = await store.createLease({
    unitId: 'unit-124-w-cherokee-a',
    personId: person.id,
    startDate: '2026-01-01',
    endDate: '2027-12-31',
    rentCents: 145000,
  });
  await store.createInvoice({
    leaseId: lease.id,
    periodStart: '2027-02-01',
    periodEnd: '2027-02-28',
    amountCents: 145000,
  });
  const now = new Date('2027-01-22T17:00:00.000Z');
  const sent = { leaseId: lease.id, messageType: 'invoice_notice', sentDate: '2027-01-22', periodStart: '2027-02-01' };
  await store.createCommunicationLog({ ...sent, preview: true });

  const inPreview = await previewCommunications(store, now, { RENT_COMMUNICATIONS_PREVIEW: 'true' });
  assert.equal(inPreview.messages.length, 0, 'preview does not repeat itself');
  const live = await previewCommunications(store, now, {});
  assert.equal(live.messages[0].messageType, 'invoice_notice');
  assert.equal(live.messages[0].alreadySentToday, false);

  await store.createCommunicationLog({ ...sent, preview: false });
  assert.equal((await previewCommunications(store, now, {})).messages.length, 0, 'live does not repeat itself');
  await assert.rejects(() => store.createCommunicationLog({ ...sent, preview: false }));
});
