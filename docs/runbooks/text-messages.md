# Text messages (Sent)

The site sends every text from a template approved in Sent. Free-form texts are blocked until the person has replied to us, and Sent reports that only after it has accepted the send.

- **Wording and slugs:** `api/src/lib/smsTemplates.js`. Each entry must exist in Sent with the same slug, text, and variables.
- **Sending:** `api/src/lib/sentNotify.js` checks the outcome about 3 seconds after each send. A blocked, filtered, or failed text counts as not sent, and the email still goes out.
- **On/off switch:** `TEXTS_ENABLED` (Terraform `texts_enabled`) is on in staging and off in production. While off, no text is sent, staff alerts included, and the consent page offers email only. Turn it on in production only after Jeff approves texting.
- **Preview:** texts go to `ALERT_PHONE`. Where the template has a name, it reads "Name (TEST for +1...)".

## One-time setup

1. In Sent, create a sender profile for West Cherokee Properties with its own brand and campaign. Carriers tie a campaign to one business, so it cannot share another business's registration.
2. Register US 10DLC on that profile. `/privacy`, `/terms`, and `/consent` must be live on westcherokee.com first, because reviewers open them.
3. Create the templates **inside that profile**. Templates are not shared between the organization and its profiles.
4. Create an API key for the profile and store it as `SENT-API-KEY` in `kv-wcp-shared` ([rotate-secrets.md](rotate-secrets.md)). A profile key always sends as that profile, so the code sends no `x-profile-id`.

Until the registration is approved, every US text fails with `DELIVERY_003`. Retrying does not help.

## Changing wording

1. Add a new template in Sent under a new name and wait for approval. Editing an approved template can stop it sending during review.
2. Point the entry in `smsTemplates.js` at the new slug and text, and deploy.

| Error | Meaning |
|---|---|
| `RESOURCE_002` | No template with that slug on the profile whose key we use |
| `BUSINESS_005`, `BUSINESS_012` | Template not approved yet |
| `DELIVERY_003` | US registration not approved yet |
