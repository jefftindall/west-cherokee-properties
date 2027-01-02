// No imports: the public /consent page renders this same wording at build time.

/** Bump when the wording below changes. Each answer stores the version and the text, with the full address filled in. */
export const CONSENT_WORDING_VERSION = '2027-01-01';

export function consentWording(channel, contact) {
  const topics =
    'rent invoices, payment reminders, late-payment notices, and follow-ups about my home and account. ' +
    'Some messages may be written and sent by an automated assistant.';
  if (channel === 'sms') {
    return (
      `I agree to receive automated text messages from West Cherokee Properties at ${contact}: ${topics} ` +
      'Up to 12 messages a month. Message and data rates may apply. Reply STOP to opt out or HELP for help. ' +
      'Consent is not a condition of renting.'
    );
  }
  return (
    `I agree to receive automated emails from West Cherokee Properties at ${contact}: ${topics} ` +
    'I can change this at any time by contacting the office. Consent is not a condition of renting.'
  );
}
