export type OfficePerson = {
  id: string;
  displayName: string;
  email?: string;
  emailKey?: string;
  phone?: string;
  autoCommunicationsEnabled?: boolean;
  emailConsentStatus?: string;
  emailConsentValue?: string;
  smsConsentStatus?: string;
  smsConsentValue?: string;
  manualCheckStatus?: string;
};

/** What the renter answered for a channel, in words for staff. */
export function consentLabel(person: OfficePerson, channel: 'email' | 'sms') {
  const status = channel === 'email' ? person.emailConsentStatus : person.smsConsentStatus;
  const value = (channel === 'email' ? person.emailConsentValue : person.smsConsentValue) || '';
  const digits = (person.phone || '').replace(/\D/g, '');
  const current =
    channel === 'email'
      ? (person.email || '').trim().toLowerCase() === value
      : value !== '' && digits.slice(-10) === value.slice(-10);
  if (!status) return 'Not asked or no answer';
  if (status === 'declined') return 'Said no';
  if (!current) return 'Ask again (contact changed)';
  return status === 'granted_preview' ? 'Yes (test only)' : 'Yes';
}

export function formatPersonContact(person: OfficePerson) {
  if (person.email) return person.email;
  if (person.phone) return person.phone;
  if (person.emailKey?.startsWith('phone:')) {
    const digits = person.emailKey.slice('phone:'.length);
    if (digits.length === 10) {
      return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
    }
    return digits;
  }
  return '';
}

export function formatPersonLabel(person: OfficePerson) {
  const contact = formatPersonContact(person);
  return contact ? `${person.displayName} · ${contact}` : person.displayName;
}

export function renterSelectOptions(people: OfficePerson[], excludeIds: string[] = []) {
  const blocked = new Set(excludeIds);
  return people
    .filter((person) => !blocked.has(person.id))
    .map(
      (person) =>
        `<option value="${person.id}">${formatPersonLabel(person).replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</option>`,
    )
    .join('');
}
