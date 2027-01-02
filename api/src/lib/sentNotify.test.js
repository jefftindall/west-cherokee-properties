import assert from 'node:assert/strict';
import test from 'node:test';
import { alertPhoneE164, sendSms, sendStaffSms, sendTenantSms, sentConfigured, sentSandbox } from './sentNotify.js';
import { SMS_TEMPLATES, smsTemplate, templateVariables } from './smsTemplates.js';

test('sentConfigured needs texts switched on and a real API key', () => {
  const on = { TEXTS_ENABLED: 'true' };
  assert.equal(sentConfigured({ ...on, SENT_API_KEY: '' }), false);
  assert.equal(sentConfigured({ ...on, SENT_API_KEY: 'REPLACE_ME' }), false);
  assert.equal(sentConfigured({ ...on, SENT_API_KEY: 'key-1' }), true);
  assert.equal(sentConfigured({ SENT_API_KEY: 'key-1' }), false, 'off unless set');
});

test('no text leaves while texts are off', async () => {
  const sent = fakeSent();
  await assert.rejects(() => sendSms({ ...message, ...sent, env: { SENT_API_KEY: 'key-1' } }), /Texts are off/);
  assert.equal(sent.calls.length, 0);
});

test('sentSandbox reads SENT_SANDBOX', () => {
  assert.equal(sentSandbox({}), false);
  assert.equal(sentSandbox({ SENT_SANDBOX: 'true' }), true);
});

test('alertPhoneE164 normalizes ALERT_PHONE', () => {
  assert.equal(alertPhoneE164({ ALERT_PHONE: '(404) 555-0199' }), '+14045550199');
  assert.equal(alertPhoneE164({ ALERT_PHONE: 'bad' }), '');
});

/** Fake Sent: records calls, accepts the send, then reports `outcome` for the message. */
function fakeSent(outcome = { status: 'SENT' }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const data = init.method === 'POST' ? { recipients: [{ message_id: 'msg-1' }] } : outcome;
    return { ok: true, status: 202, json: async () => ({ data }) };
  };
  return { calls, fetchImpl, statusDelayMs: 0 };
}

const message = { to: '+14045550100', template: 'wcp_rent_balance', parameters: { name: 'Jordan', balance: '$5.00' } };

test('sendSms sends a template, and sandbox skips the outcome check', async () => {
  const sent = fakeSent();
  const result = await sendSms({ ...message, ...sent, env: { TEXTS_ENABLED: 'true', SENT_API_KEY: 'key-1', SENT_SANDBOX: 'true' } });
  assert.equal(result.messageId, 'msg-1');
  assert.equal(result.sandbox, true);
  assert.equal(sent.calls.length, 1);
  assert.equal(sent.calls[0].url, 'https://api.sent.dm/v3/messages');
  assert.equal(sent.calls[0].init.headers['x-api-key'], 'key-1');
  assert.deepEqual(sent.calls[0].body, {
    to: ['+14045550100'],
    channel: ['sms'],
    template: { slug: 'wcp_rent_balance', parameters: { name: 'Jordan', balance: '$5.00' } },
    sandbox: true,
  });
});

test('sendSms reports the status Sent gives after accepting', async () => {
  const sent = fakeSent({ status: 'SENT' });
  const result = await sendSms({ ...message, ...sent, env: { TEXTS_ENABLED: 'true', SENT_API_KEY: 'key-1' } });
  assert.equal(result.status, 'SENT');
  assert.equal(sent.calls[1].url, 'https://api.sent.dm/v3/messages/msg-1');
});

test('an accepted text that Sent then blocks is an error', async () => {
  const sent = fakeSent({ status: 'BLOCKED', reason_code: 'BUSINESS_005' });
  await assert.rejects(
    () => sendSms({ ...message, ...sent, env: { TEXTS_ENABLED: 'true', SENT_API_KEY: 'key-1' } }),
    (err) => err.name === 'SentSendError' && /BLOCKED BUSINESS_005/.test(err.message),
  );
});

test('an unreadable status does not fail the send', async () => {
  const sent = fakeSent();
  const fetchImpl = async (url, init) => {
    if (init.method !== 'POST') throw new Error('offline');
    return sent.fetchImpl(url, init);
  };
  const result = await sendSms({ ...message, fetchImpl, statusDelayMs: 0, env: { TEXTS_ENABLED: 'true', SENT_API_KEY: 'key-1' } });
  assert.equal(result.status, 'unknown');
});

test('preview goes to ALERT_PHONE and marks the name', async () => {
  const sent = fakeSent();
  await sendSms({ ...message, ...sent, preview: true, env: { TEXTS_ENABLED: 'true', SENT_API_KEY: 'key-1', ALERT_PHONE: '4045550199' } });
  assert.deepEqual(sent.calls[0].body.to, ['+14045550199']);
  assert.equal(sent.calls[0].body.template.parameters.name, 'Jordan (TEST for +14045550100)');
});

test('sendTenantSms rejects invalid phone', async () => {
  await assert.rejects(() => sendTenantSms({ ...message, to: '123', env: { TEXTS_ENABLED: 'true', SENT_API_KEY: 'key-1' } }), /valid US number/);
});

test('sendStaffSms uses ALERT_PHONE', async () => {
  const sent = fakeSent();
  await sendStaffSms({
    ...smsTemplate('staff_inquiry', { name: 'Jo\nSmith', reference: 'r1' }),
    ...sent,
    env: { TEXTS_ENABLED: 'true', SENT_API_KEY: 'key-1', ALERT_PHONE: '6785550100' },
  });
  assert.deepEqual(sent.calls[0].body.to, ['+16785550100']);
  assert.deepEqual(sent.calls[0].body.template.parameters, { name: 'Jo Smith', reference: 'r1' });
});

test('sendSms includes the Sent error code on a refusal', async () => {
  const fetchImpl = async () => ({ ok: false, status: 404, json: async () => ({ error: { code: 'RESOURCE_002' } }) });
  await assert.rejects(
    () => sendSms({ ...message, env: { TEXTS_ENABLED: 'true', SENT_API_KEY: 'key-1' }, fetchImpl }),
    (err) => err.name === 'SentSendError' && /404 RESOURCE_002/.test(err.message),
  );
});

test('every template names the sender, offers STOP, and has an example for each value', () => {
  for (const [type, entry] of Object.entries(SMS_TEMPLATES)) {
    assert.match(entry.body, /^West Cherokee Properties/, type);
    assert.match(entry.body, /Reply STOP to opt out\.$/, type);
    assert.match(entry.slug, /^[a-z0-9_]+$/, type);
    assert.deepEqual(templateVariables(type).sort(), Object.keys(entry.examples).sort(), type);
  }
});

test('smsTemplate throws when a value is missing', () => {
  assert.throws(() => smsTemplate('balance_notice', { name: 'Jordan' }), /Missing balance/);
});
