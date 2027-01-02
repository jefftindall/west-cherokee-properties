import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { sendTenantEmail } from './acsNotify.js';
import { CONSENT_WORDING_VERSION, consentWording, MANUAL_CHECK_WORDING } from './consentWording.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';
import { formatPhoneDisplay, toE164 } from './people.js';
import { sentConfigured, sendTenantSms } from './sentNotify.js';
import { smsTemplate } from './smsTemplates.js';
import { rentCommunicationsPreview } from './stripeWebhook.js';

export const CONSENT_LINK_DAYS = 14;
export const CODE_MINUTES = 10;
export const CODE_MAX_ATTEMPTS = 5;
export const CODE_MAX_SENDS = 5;
const CODE_COOLDOWN_MS = 60_000;
const CHANNELS = ['email', 'sms'];

const MSG_LINK_INVALID = 'This link has expired or is no longer valid. Please ask the office for a new one.';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function codeHash(requestId, channel, code) {
  return sha256(`${requestId}:${channel}:${code}`);
}

/** Comparable address on file for a channel, or '' when there is none we can use. */
function contactValue(person, channel) {
  if (channel === 'sms') return toE164(person?.phone || '');
  return String(person?.email || '').trim().toLowerCase();
}

/**
 * True only when the renter confirmed this channel for the exact address now on file.
 * Answers given in preview (codes redirected to staff) never count for live sends.
 */
export function channelConsented(person, channel, env = process.env) {
  const value = contactValue(person, channel);
  if (!value || person[`${channel}ConsentValue`] !== value) return false;
  const status = person[`${channel}ConsentStatus`];
  return status === 'granted' || (status === 'granted_preview' && rentCommunicationsPreview(env));
}

/** Channels we can actually offer right now. */
function channelAvailable(person, channel, env) {
  return Boolean(contactValue(person, channel)) && (channel === 'email' || sentConfigured(env));
}

function maskContact(channel, value) {
  if (!value) return '';
  if (channel === 'sms') return `(•••) •••-${value.slice(-4)}`;
  const [user, domain] = value.split('@');
  return `${user.slice(0, 1)}•••@${domain || ''}`;
}

export async function createConsentLink(
  store,
  person,
  { source, verifiedEmail = '', createdBy = '', env = process.env, now = new Date() },
) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + CONSENT_LINK_DAYS * 86_400_000);
  await store.createConsentRequest({
    personId: person.id,
    tokenHash: sha256(token),
    source,
    verifiedEmail,
    createdBy,
    expiresAt,
  });
  const site = String(env.SITE_URL || 'https://westcherokee.com').replace(/\/+$/, '');
  // Fragment, not query: browsers never send it to servers, logs, or referrers.
  return { url: `${site}/consent#${token}`, expiresAt };
}

/** Explicit staff action. Opening the emailed link is what proves the renter controls that address. */
export async function emailConsentRequest(
  store,
  person,
  { createdBy = '', env = process.env, now = new Date(), sendEmail = sendTenantEmail } = {},
) {
  const email = contactValue(person, 'email');
  if (!email) throw new ValidationError('This renter has no email on file. Copy a consent link instead.');
  const preview = rentCommunicationsPreview(env);
  const { url, expiresAt } = await createConsentLink(store, person, {
    source: 'email',
    verifiedEmail: email,
    createdBy,
    env,
    now,
  });
  try {
    await sendEmail({
      to: person.email,
      subject: 'Please confirm how we may contact you',
      plainText:
        `Hi ${person.displayName},\n\n` +
        'We are moving rent invoices, reminders, and account messages to our own website' +
        (sentConfigured(env)
          ? ', and we would like to add text messages. Please tell us whether we may email you, text you, or both:\n\n'
          : '. Please tell us whether we may email them to you:\n\n') +
        `${url}\n\n` +
        `It takes about a minute. The link is only for you and works for ${CONSENT_LINK_DAYS} days. ` +
        'If you prefer no messages, we will ask you to agree to check your balance and pay on time without them.\n\n— West Cherokee Properties',
      preview,
      env,
    });
  } catch {
    // 409, not 500: the browser client retries 5xx, which could email the renter repeatedly.
    throw new ConflictError('The consent email could not be sent. Check the email settings and try again.');
  }
  return { sent: true, preview, expiresAt };
}

async function openRequest(store, token, now) {
  const request = await store.getConsentRequestByTokenHash(sha256(String(token || '')));
  if (!request || new Date(request.expiresAt) <= now) throw new NotFoundError(MSG_LINK_INVALID);
  const person = await store.getPerson(request.personId);
  if (!person) throw new NotFoundError(MSG_LINK_INVALID);
  // The office corrected the email after sending: whoever got the old message must not answer.
  if (request.verifiedEmail && request.verifiedEmail !== contactValue(person, 'email')) {
    throw new NotFoundError(MSG_LINK_INVALID);
  }
  return { request, person };
}

function needsCode(request, person, channel, env) {
  if (channelConsented(person, channel, env)) return false;
  return !(channel === 'email' && request.verifiedEmail);
}

export async function viewConsent(store, token, { env = process.env, now = new Date() } = {}) {
  const { request, person } = await openRequest(store, token, now);
  const channels = {};
  for (const channel of CHANNELS) {
    const masked = maskContact(channel, contactValue(person, channel));
    channels[channel] = {
      available: channelAvailable(person, channel, env),
      contact: masked,
      wording: consentWording(channel, masked),
      consented: channelConsented(person, channel, env),
      needsCode: needsCode(request, person, channel, env),
    };
  }
  return {
    channels,
    manualCheck: {
      wording: MANUAL_CHECK_WORDING,
      accepted: person.manualCheckStatus === 'accepted' || (person.manualCheckStatus === 'accepted_preview' && rentCommunicationsPreview(env)),
    },
  };
}

export async function sendConsentCode(
  store,
  token,
  channel,
  { env = process.env, now = new Date(), sendEmail = sendTenantEmail, sendSms = sendTenantSms } = {},
) {
  const { request, person } = await openRequest(store, token, now);
  const to = contactValue(person, channel);
  if (!to) throw new ValidationError('We have no contact on file for that. Please call the office.');
  if (!channelAvailable(person, channel, env)) {
    throw new ValidationError('That option is not available right now. Please call the office.');
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const reserved = await store.reserveConsentCode({
    requestId: request.id,
    channel,
    codeHash: codeHash(request.id, channel, code),
    sentTo: to,
    now,
    expiresAt: new Date(now.getTime() + CODE_MINUTES * 60_000),
    cooldownBefore: new Date(now.getTime() - CODE_COOLDOWN_MS),
    maxSends: CODE_MAX_SENDS,
  });
  if (!reserved) {
    const existing = await store.getConsentCode(request.id, channel);
    if (existing && existing.sends >= CODE_MAX_SENDS) {
      throw new ConflictError('Too many codes were requested. Please ask the office for a new link.');
    }
    // Also covers the browser client retrying a slow request: the first code is still good.
    return { sent: false, recentlySent: true };
  }

  const preview = rentCommunicationsPreview(env);
  const text = `West Cherokee Properties: your confirmation code is ${code}. It expires in ${CODE_MINUTES} minutes.`;
  const email = { to, subject: 'Your confirmation code', plainText: text, preview, env };
  try {
    if (channel === 'sms') {
      // Preview only: copy the code to the staff inbox first, because a test text may be sandboxed or blocked.
      if (preview) await sendEmail({ ...email, to: `text to ${to}` });
      await sendSms({ to, ...smsTemplate('consent_code', { code }), preview, env });
    } else {
      await sendEmail(email);
    }
  } catch {
    await store.releaseConsentCode(request.id, channel);
    throw new ConflictError('We could not send a code right now. Please try again, or contact the office.');
  }
  return { sent: true, recentlySent: false };
}

async function checkCode(store, request, channel, to, code, now) {
  const label = channel === 'sms' ? 'text message' : 'email';
  const digits = String(code || '').replace(/\D/g, '');
  if (digits.length !== 6) throw new ValidationError(`Enter the 6-digit code we sent by ${label}.`);
  const row = await store.takeConsentCodeAttempt({
    requestId: request.id,
    channel,
    now,
    maxAttempts: CODE_MAX_ATTEMPTS,
  });
  if (!row) throw new ValidationError(`That ${label} code has expired. Please request a new one.`);
  const match = timingSafeEqual(Buffer.from(row.codeHash), Buffer.from(codeHash(request.id, channel, digits)));
  if (!match || row.sentTo !== to) throw new ValidationError(`That ${label} code does not match. Please try again.`);
}

/** Nothing is saved unless each agreed channel is confirmed, or a renter who wants none accepts the manual check. */
export async function submitConsent(store, token, answers, { env = process.env, now = new Date() } = {}) {
  const { request, person } = await openRequest(store, token, now);
  const preview = rentCommunicationsPreview(env);
  const decisions = [];
  for (const channel of CHANNELS) {
    const to = contactValue(person, channel);
    const agreed = Boolean(answers[channel]);
    if (!channelAvailable(person, channel, env)) {
      if (agreed) throw new ValidationError('That option is not available right now. Please call the office.');
      continue; // never asked, so not a "no"
    }
    let verifiedBy = 'none';
    if (agreed) {
      if (needsCode(request, person, channel, env)) {
        await checkCode(store, request, channel, to, answers[`${channel}Code`], now);
        verifiedBy = 'code';
      } else {
        verifiedBy = channelConsented(person, channel, env) ? 'earlier_answer' : 'email_link';
      }
    }
    decisions.push({
      channel,
      decision: agreed ? (preview ? 'granted_preview' : 'granted') : 'declined',
      contactValue: to,
      verifiedBy,
      wording: consentWording(channel, channel === 'sms' ? formatPhoneDisplay(to) : to),
    });
  }
  if (!decisions.length) throw new ValidationError('We have no contact on file for you. Please call the office.');
  if (!decisions.some((row) => row.decision.startsWith('granted'))) {
    if (!answers.manualCheck) {
      throw new ValidationError('Choose emails or texts, or agree to check your balance and pay on time without them.');
    }
    decisions.push({
      channel: 'manual',
      decision: preview ? 'accepted_preview' : 'accepted',
      contactValue: '',
      verifiedBy: 'none',
      wording: MANUAL_CHECK_WORDING,
    });
  }
  await store.recordConsentDecisions({
    personId: person.id,
    requestId: request.id,
    decisions,
    wordingVersion: CONSENT_WORDING_VERSION,
    now,
  });
  return viewConsent(store, token, { env, now });
}
