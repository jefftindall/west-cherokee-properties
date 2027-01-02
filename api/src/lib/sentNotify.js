import { toE164 } from './people.js';

const SENT_MESSAGES_URL = 'https://api.sent.dm/v3/messages';

/** Texts are switched on (TEXTS_ENABLED, off unless set) and the Sent key is real. */
export function sentConfigured(env = process.env) {
  if (String(env.TEXTS_ENABLED || '').trim().toLowerCase() !== 'true') return false;
  const key = String(env.SENT_API_KEY || '').trim();
  return Boolean(key && key !== 'REPLACE_ME');
}

export function sentSandbox(env = process.env) {
  return String(env.SENT_SANDBOX || '').trim().toLowerCase() === 'true';
}

export function alertPhoneE164(env = process.env) {
  return toE164(env.ALERT_PHONE || '');
}

function configError(message) {
  const err = new Error(message);
  err.name = 'SentConfigError';
  return err;
}

function sendError(message) {
  const err = new Error(message);
  err.name = 'SentSendError';
  return err;
}

/** Sent accepts a text first and blocks it afterwards, so acceptance alone is not success. */
const STATUS_CHECK_DELAY_MS = 3000;
const NOT_DELIVERED = new Set(['BLOCKED', 'FAILED', 'FILTERED', 'CANCELLED']);

/** One look only: Sent caches reads for 15 seconds. An unreadable status is not a failure. */
async function checkOutcome(messageId, { apiKey, fetchImpl, delayMs }) {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  let data;
  try {
    const response = await fetchImpl(`${SENT_MESSAGES_URL}/${messageId}`, { headers: { 'x-api-key': apiKey } });
    if (!response.ok) return 'unknown';
    data = (await response.json())?.data;
  } catch {
    return 'unknown';
  }
  const status = String(data?.status || 'unknown').toUpperCase();
  if (NOT_DELIVERED.has(status)) {
    throw sendError(`Sent did not deliver the text (${[status, data.reason_code].filter(Boolean).join(' ')})`);
  }
  return status;
}

/**
 * Low-level Sent SMS send. `to` must already be E.164; `template` is an approved slug from smsTemplates.js.
 * Preview redirects to ALERT_PHONE. Template wording is fixed, so preview marks the name when there is one.
 */
export async function sendSms({
  to,
  template,
  parameters = {},
  preview = false,
  env = process.env,
  fetchImpl = fetch,
  statusDelayMs = STATUS_CHECK_DELAY_MS,
}) {
  if (!sentConfigured(env)) throw configError('Texts are off (TEXTS_ENABLED) or SENT_API_KEY is missing');
  if (!template) throw configError('Missing Sent template');

  const apiKey = String(env.SENT_API_KEY || '').trim();
  const intended = String(to || '').trim();
  const recipient = preview ? alertPhoneE164(env) : intended;
  if (!recipient) throw configError(preview ? 'Missing ALERT_PHONE for SMS preview' : 'Missing SMS recipient');

  const values =
    preview && parameters.name
      ? { ...parameters, name: `${parameters.name} (TEST for ${intended})` }
      : parameters;
  const sandbox = sentSandbox(env);
  const payload = {
    to: [recipient],
    channel: ['sms'],
    template: { slug: template, parameters: values },
  };
  if (sandbox) payload.sandbox = true;

  let response;
  try {
    response = await fetchImpl(SENT_MESSAGES_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    throw sendError(err instanceof Error ? err.message : 'Sent network error');
  }

  const json = await response.json().catch(() => null);
  if (!response.ok) {
    throw sendError(`Sent SMS failed (${[response.status, json?.error?.code].filter(Boolean).join(' ')})`);
  }

  const messageId = json?.data?.recipients?.[0]?.message_id || null;
  const status =
    messageId && !sandbox ? await checkOutcome(messageId, { apiKey, fetchImpl, delayMs: statusDelayMs }) : 'unknown';
  return { ok: true, to: recipient, intendedTo: intended, preview: Boolean(preview), messageId, status, sandbox };
}

export async function sendTenantSms({ to, ...message }) {
  const e164 = toE164(to);
  if (!e164) throw configError('Tenant phone is not a valid US number');
  return sendSms({ ...message, to: e164 });
}

/** Staff/ops pager: always ALERT_PHONE, never the preview redirect. */
export async function sendStaffSms({ env = process.env, ...message }) {
  const to = alertPhoneE164(env);
  if (!to) throw configError('Missing ALERT_PHONE');
  return sendSms({ ...message, to, preview: false, env });
}
