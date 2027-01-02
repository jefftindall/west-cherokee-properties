import assert from 'node:assert/strict';
import test from 'node:test';
import {
  channelConsented,
  createConsentLink,
  emailConsentRequest,
  sendConsentCode,
  submitConsent,
  viewConsent,
} from './consent.js';
import { runRentCommunicationScheduler, sendLeaseBalanceNotice } from './rentCommunications.js';
import { createMemoryStore } from './store.js';

const env = { TEXTS_ENABLED: 'true', SENT_API_KEY: 'key', SITE_URL: 'https://wcp.example' };
const now = new Date('2027-01-10T15:00:00Z');
const later = (ms) => new Date(now.getTime() + ms);

async function setup(contact = { email: 'Jordan@Example.com', phone: '4045550100' }) {
  const store = createMemoryStore();
  const person = await store.upsertPerson({ displayName: 'Jordan', ...contact });
  return { store, person };
}

async function emailedToken(store, person, testEnv = env) {
  let mail;
  await emailConsentRequest(store, person, { env: testEnv, now, sendEmail: async (m) => { mail = m; } });
  return mail.plainText.match(/https:\/\/wcp\.example\/consent#(\S+)/)[1];
}

async function linkToken(store, person) {
  return (await createConsentLink(store, person, { source: 'office', env, now })).url.split('#')[1];
}

async function getCode(store, token, channel, at = now, testEnv = env) {
  let text;
  await sendConsentCode(store, token, channel, {
    env: testEnv,
    now: at,
    sendSms: async (m) => { text = m.parameters.code; },
    sendEmail: async (m) => { text = m.plainText; },
  });
  return text.match(/\d{6}/)[0];
}

test('emailed link confirms email; texts need a code; the answer is recorded with wording', async () => {
  const { store, person } = await setup();
  const token = await emailedToken(store, person);
  const view = await viewConsent(store, token, { env, now });
  assert.equal(view.channels.email.needsCode, false);
  assert.equal(view.channels.sms.needsCode, true);
  assert.doesNotMatch(JSON.stringify(view), /jordan@example\.com|4045550100/i, 'contact is masked');

  await assert.rejects(() => submitConsent(store, token, { email: true, sms: true }, { env, now }), /6-digit/);
  assert.equal((await store.getPerson(person.id)).emailConsentStatus, '', 'nothing saved on failure');

  const smsCode = await getCode(store, token, 'sms');
  await submitConsent(store, token, { email: true, sms: true, smsCode }, { env, now });
  const saved = await store.getPerson(person.id);
  assert.equal(saved.autoCommunicationsEnabled, true);
  assert.ok(channelConsented(saved, 'email', env) && channelConsented(saved, 'sms', env));
  const events = await store.listConsentEvents(person.id);
  assert.deepEqual(events.map((e) => e.verifiedBy), ['email_link', 'code']);
  assert.match(events[1].wording, /\(404\) 555-0100.*STOP/);
});

test('a link staff hand over does not count as proof of the email', async () => {
  const { store, person } = await setup();
  const token = await linkToken(store, person);
  await assert.rejects(() => submitConsent(store, token, { email: true, sms: false }, { env, now }), /6-digit/);
  const emailCode = await getCode(store, token, 'email');
  await submitConsent(store, token, { email: true, sms: false, emailCode }, { env, now });
  const saved = await store.getPerson(person.id);
  assert.equal(saved.smsConsentStatus, 'declined');
});

test('codes lock after five wrong guesses, expire, and cannot be resent at once', async () => {
  const { store, person } = await setup();
  const token = await linkToken(store, person);
  const code = await getCode(store, token, 'sms');
  const again = await sendConsentCode(store, token, 'sms', { env, now: later(1000), sendSms: async () => assert.fail() });
  assert.equal(again.recentlySent, true);
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(() => submitConsent(store, token, { sms: true, smsCode: wrong }, { env, now }), /does not match/);
  }
  await assert.rejects(() => submitConsent(store, token, { sms: true, smsCode: code }, { env, now }), /expired/);
  const fresh = await getCode(store, token, 'sms', later(61_000));
  await assert.rejects(
    () => submitConsent(store, token, { sms: true, smsCode: fresh }, { env, now: later(61_000 + 10 * 60_000) }),
    /expired/,
  );
});

test('a code that fails to send can be requested again right away', async () => {
  const { store, person } = await setup();
  const token = await linkToken(store, person);
  await assert.rejects(
    () => sendConsentCode(store, token, 'sms', { env, now, sendSms: async () => { throw new Error('down'); } }),
    { name: 'ConflictError' },
  );
  assert.ok(await getCode(store, token, 'sms', later(1000)));
});

test('links expire, and an emailed link dies when the office corrects the email', async () => {
  const { store, person } = await setup();
  const token = await emailedToken(store, person);
  await assert.rejects(() => viewConsent(store, token, { env, now: later(15 * 86_400_000) }), /expired/);
  await assert.rejects(() => viewConsent(store, 'not-a-real-token', { env, now }), /expired/);
  await store.updatePerson(person.id, { email: 'new@example.com' });
  await assert.rejects(() => viewConsent(store, token, { env, now }), /expired/);
});

test('changing the phone ends text consent only; test-mode answers never count live', async () => {
  const { store, person } = await setup();
  const token = await emailedToken(store, person);
  const smsCode = await getCode(store, token, 'sms');
  await submitConsent(store, token, { email: true, sms: true, smsCode }, { env, now });
  const moved = await store.updatePerson(person.id, { phone: '6785550199' });
  assert.equal(channelConsented(moved, 'sms', env), false);
  assert.equal(channelConsented(moved, 'email', env), true);

  const other = await setup();
  const previewEnv = { ...env, RENT_COMMUNICATIONS_PREVIEW: 'true' };
  const previewToken = await emailedToken(other.store, other.person, previewEnv);
  await submitConsent(other.store, previewToken, { email: true, sms: false }, { env: previewEnv, now });
  const saved = await other.store.getPerson(other.person.id);
  assert.equal(channelConsented(saved, 'email', previewEnv), true);
  assert.equal(channelConsented(saved, 'email', env), false);
});

test('in preview the text code is also copied to the staff inbox', async () => {
  const { store, person } = await setup();
  const token = await linkToken(store, person);
  const previewEnv = { ...env, RENT_COMMUNICATIONS_PREVIEW: 'true' };
  const mails = [];
  await sendConsentCode(store, token, 'sms', {
    env: previewEnv, now, sendSms: async () => {}, sendEmail: async (m) => mails.push(m),
  });
  assert.equal(mails.length, 1);
  assert.equal(mails[0].preview, true);
});

test('texts that were never offered are not recorded as a no', async () => {
  const { store, person } = await setup({ email: 'jordan@example.com', phone: '' });
  const token = await emailedToken(store, person);
  await submitConsent(store, token, { email: true, sms: false }, { env, now });
  assert.equal((await store.getPerson(person.id)).smsConsentStatus, '');
});

test('the staff checkbox alone sends nothing, and a no to texts also stops one-off texts', async () => {
  const { store, person } = await setup({ phone: '4045550100' });
  await store.updatePerson(person.id, { autoCommunicationsEnabled: true });
  const lease = await store.createLease({
    unitId: 'unit-124-w-cherokee-a', personId: person.id, startDate: '2026-01-01', endDate: '2027-12-31', rentCents: 145000,
  });
  await store.createInvoice({ leaseId: lease.id, periodStart: '2027-02-01', periodEnd: '2027-02-28', amountCents: 145000 });
  const live = { ...env, RENT_COMMUNICATIONS_ENABLED: 'true' };
  const result = await runRentCommunicationScheduler(store, live, new Date('2027-02-01T17:00:00Z'));
  assert.equal(result.sent, 0);
  assert.equal(result.skippedNoConsent, 1);

  const token = await linkToken(store, person);
  await submitConsent(store, token, { email: false, sms: false, manualCheck: true }, { env, now });
  await assert.rejects(() => sendLeaseBalanceNotice(store, lease.id, { env: live, now }), /no email or phone/);
});

test('while texts are off, only email is offered', async () => {
  const { store, person } = await setup();
  const textsOff = { ...env, TEXTS_ENABLED: 'false' };
  let mail;
  await emailConsentRequest(store, person, { env: textsOff, now, sendEmail: async (m) => { mail = m; } });
  assert.doesNotMatch(mail.plainText, /text/i);
  const token = mail.plainText.match(/#(\S+)/)[1];
  assert.equal((await viewConsent(store, token, { env: textsOff, now })).channels.sms.available, false);
  await assert.rejects(() => sendConsentCode(store, token, 'sms', { env: textsOff, now }), /not available/);
  await submitConsent(store, token, { email: true, sms: false }, { env: textsOff, now });
  const saved = await store.getPerson(person.id);
  assert.equal(saved.emailConsentStatus, 'granted');
  assert.equal(saved.smsConsentStatus, '', 'never asked, so they can be asked later');
});

test('choosing no messages requires agreeing to check and pay without notices', async () => {
  const { store, person } = await setup();
  const token = await emailedToken(store, person);
  await assert.rejects(() => submitConsent(store, token, { email: false, sms: false }, { env, now }), /pay on time/);
  assert.equal((await store.listConsentEvents(person.id)).length, 0);
  const view = await submitConsent(store, token, { email: false, sms: false, manualCheck: true }, { env, now });
  assert.equal(view.manualCheck.accepted, true);
  const event = (await store.listConsentEvents(person.id)).find((row) => row.channel === 'manual');
  assert.match(event.wording, /does not change what I owe/);
  await submitConsent(store, token, { email: true, sms: false }, { env, now });
  assert.equal((await store.getPerson(person.id)).manualCheckStatus, '', 'choosing messages replaces it');
});

test('a renter with no usable channel can still accept the no-messages terms', async () => {
  const { store, person } = await setup({ phone: '4045550100' });
  const token = await linkToken(store, person);
  const noTexts = { SITE_URL: env.SITE_URL };
  const view = await submitConsent(store, token, { email: false, sms: false, manualCheck: true }, { env: noTexts, now });
  assert.equal(view.manualCheck.accepted, true);
  assert.equal((await store.getPerson(person.id)).smsConsentStatus, '');
});
