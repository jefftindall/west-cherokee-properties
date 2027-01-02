/**
 * Every text the site sends. Sent delivers a first text only from a template approved on the
 * account, so each entry here must exist in Sent with the same slug, wording, and variables.
 * Changing wording means a new review in Sent: see docs/runbooks/text-messages.md.
 */
const BRAND = 'West Cherokee Properties';
const PORTAL = 'https://westcherokee.com/portal/invoices';
const STOP = 'Reply STOP to opt out.';

export const SMS_TEMPLATES = {
  consent_code: {
    slug: 'wcp_confirmation_code',
    category: 'authentication',
    body: `${BRAND}: your confirmation code is {{code}}. It expires in 10 minutes. ${STOP}`,
    examples: { code: '123456' },
  },
  invoice_notice: {
    slug: 'wcp_rent_posted',
    category: 'utility',
    body: `${BRAND}: Hi {{name}}, your {{month}} rent charge is posted. Balance due on the 1st: {{balance}}. View or pay: ${PORTAL} ${STOP}`,
    examples: { name: 'Jordan', month: 'February 2027', balance: '$1,450.00' },
  },
  due_reminder: {
    slug: 'wcp_rent_due_today',
    category: 'utility',
    body: `${BRAND}: Hi {{name}}, your {{month}} rent is due today. Balance: {{balance}}. View or pay: ${PORTAL} ${STOP}`,
    examples: { name: 'Jordan', month: 'February 2027', balance: '$1,450.00' },
  },
  grace_warning: {
    slug: 'wcp_rent_grace_period',
    category: 'utility',
    body: `${BRAND}: Hi {{name}}, your {{month}} rent has not been paid in full. Balance: {{balance}}. Pay in full by {{deadline}} to avoid a {{late_fee}} late fee: ${PORTAL} ${STOP}`,
    examples: {
      name: 'Jordan',
      month: 'February 2027',
      balance: '$1,450.00',
      deadline: 'February 4',
      late_fee: '$50.00',
    },
  },
  balance_overdue: {
    slug: 'wcp_rent_past_due',
    category: 'utility',
    body: `${BRAND}: Hi {{name}}, your {{month}} rent is past due. Balance: {{balance}}. View or pay: ${PORTAL} Questions? Contact the office. ${STOP}`,
    examples: { name: 'Jordan', month: 'February 2027', balance: '$1,500.00' },
  },
  invoice_catchup_notice: {
    slug: 'wcp_rent_posted_late',
    category: 'utility',
    body: `${BRAND}: Hi {{name}}, we posted these rent charges later than usual: {{months}}. No late fee applies to them. Balance: {{balance}}. View or pay: ${PORTAL} ${STOP}`,
    examples: { name: 'Jordan', months: 'January 2027, February 2027', balance: '$2,900.00' },
  },
  balance_notice: {
    slug: 'wcp_rent_balance',
    category: 'utility',
    body: `${BRAND}: Hi {{name}}, your current rent balance is {{balance}}. View or pay: ${PORTAL} ${STOP}`,
    examples: { name: 'Jordan', balance: '$1,450.00' },
  },
  staff_inquiry: {
    slug: 'wcp_staff_inquiry',
    category: 'utility',
    body: `${BRAND} staff alert: new website message from {{name}}. Check the staff inbox. Ref {{reference}}. ${STOP}`,
    examples: { name: 'Jordan', reference: 'a1b2c3d4' },
  },
  // Used by staffAlerts.js for refunds and disputes.
  staff_payment_alert: {
    slug: 'wcp_staff_payment_alert',
    category: 'utility',
    body: `${BRAND} staff alert: {{headline}}, {{amount}}. Check the staff inbox. Ref {{reference}}. ${STOP}`,
    examples: { headline: 'Refund recorded', amount: '$1,450.00', reference: 'a1b2c3d4' },
  },
};

export function templateVariables(type) {
  return [...SMS_TEMPLATES[type].body.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]);
}

/** Sent rejects values with line breaks, tabs, or long runs of spaces. */
function cleanValue(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** Slug plus exactly the values that template declares. A missing value is a bug, so it throws. */
export function smsTemplate(type, values) {
  const entry = SMS_TEMPLATES[type];
  if (!entry) throw new Error(`No text template for ${type}`);
  const parameters = {};
  for (const name of templateVariables(type)) {
    const value = cleanValue(values[name]);
    if (!value) throw new Error(`Missing ${name} for text template ${type}`);
    parameters[name] = value;
  }
  return { template: entry.slug, parameters };
}
