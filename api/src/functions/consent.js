import { app } from '@azure/functions';
import { z } from 'zod';
import { newCorrelationId } from '../lib/auth.js';
import { sendConsentCode, submitConsent, viewConsent } from '../lib/consent.js';
import { failureResponse, jsonOk } from '../lib/httpErrors.js';
import { getStore } from '../lib/store.js';

// Public routes: the single-renter token in the body is the credential. It is never put in a URL the server sees.
const token = z.string().min(20).max(100);
const code = z.string().trim().max(20).optional();

function consentRoute(name, route, schema, handler) {
  app.http(name, {
    methods: ['POST'],
    authLevel: 'anonymous',
    route,
    handler: async (request) => {
      const correlationId = newCorrelationId();
      try {
        const parsed = schema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) {
          const err = new Error('This link is incomplete. Please open the full link from our message.');
          err.name = 'ValidationError';
          throw err;
        }
        return jsonOk(await handler(getStore(), parsed.data));
      } catch (err) {
        const failure = failureResponse(err, correlationId);
        return { status: failure.status, jsonBody: failure.jsonBody };
      }
    },
  });
}

consentRoute('consentView', 'consent/view', z.object({ token }), (store, body) => viewConsent(store, body.token));

consentRoute(
  'consentCode',
  'consent/code',
  z.object({ token, channel: z.enum(['email', 'sms']) }),
  (store, body) => sendConsentCode(store, body.token, body.channel),
);

consentRoute(
  'consentSubmit',
  'consent/submit',
  z.object({ token, email: z.boolean(), sms: z.boolean(), manualCheck: z.boolean().optional(), emailCode: code, smsCode: code }),
  (store, body) => submitConsent(store, body.token, body),
);
