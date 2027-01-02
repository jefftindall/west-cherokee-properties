# Initial setup

Provision Azure with Terraform (bootstrap + staging/prod), connect GitHub, store secrets in Key Vault, and cut DNS over when the domain is ready.

## Prerequisites

- Azure subscription `5f82b068-cbaa-40bf-9d56-e9932a64a41c` (default `subscription_id` in stacks) + Owner or Contributor
- Azure CLI (`az login`)
- Terraform >= 1.5
- Resource providers: `Microsoft.Resources`, `Microsoft.Storage`, `Microsoft.KeyVault`, `Microsoft.Web`, `Microsoft.Authorization`, `Microsoft.Sql`
- GitHub repo [jefftindall/west-cherokee-properties](https://github.com/jefftindall/west-cherokee-properties) (`github_repo_id` `1350171621`; OIDC subjects use owner@id/repo@id)
- Permission to create Entra **workforce** app registrations
- A separate **Entra External ID** (CIAM) tenant for renters — never invite renters as B2B guests in the office tenant
- Stripe account (test keys first)
- Cloudflare Turnstile site + secret
- `gh` CLI if Terraform should write Actions variables. Local bootstrap apply still needs `export GH_TOKEN="$(gh auth token)"`. CI plan mints a short-lived GitHub App installation token from `kv-wcp-shared` (the workflow `GITHUB_TOKEN` cannot read Actions environment variables/secrets — `403 Resource not accessible by integration`).

## Layout

| Path | Purpose |
|------|---------|
| `infra/bootstrap` | Remote state + shared KV + Terraform OIDC (local state, East US 2) |
| `infra/environments/staging` | Staging SWA + env KV + Azure SQL in Central US |
| `infra/environments/prod` | Production SWA + env KV + Azure SQL in Central US |
| `infra/modules/site` | Shared module |

Names use the `wcp` prefix so they never collide with other projects on the same subscription.

## 1. Bootstrap (once, local state)

```bash
export GH_TOKEN="$(gh auth token)"
cd infra/bootstrap
terraform init -input=false
terraform plan -input=false -out=tfplan
terraform apply tfplan
```

Replace `REPLACE_ME` secrets in `kv-wcp-shared` with the `az keyvault secret set` commands in [rotate-secrets.md](runbooks/rotate-secrets.md) (public contact and Turnstile site key are filled in there; never print other values).

Bootstrap also creates the shared email service. Its first setup needs DNS records and a second apply: see [dns-and-domain.md](runbooks/dns-and-domain.md#email-sending-domain).

Then register the `wcp-terraform` GitHub App so CI can mint an installation token (apply bootstrap first so the vault placeholders exist):

```bash
node scripts/register-wcp-github-app.mjs
```

That writes `GITHUB-APP-ID`, `GITHUB-APP-INSTALLATION-ID`, and `GITHUB-APP-PRIVATE-KEY` to `kv-wcp-shared` (never prints the PEM), installs the app on this repo, and sets Actions variables `GH_APP_ID` / `GH_APP_INSTALLATION_ID`.

If the app already exists and credentials are in `kv-wcp-shared`:

```bash
node scripts/register-wcp-github-app.mjs --from-keyvault
```

Or import from a downloaded PEM:

```bash
node scripts/register-wcp-github-app.mjs --app-id <id> --pem-file /path/to/app.pem --installation-id <id>
```

## 2. Staging and prod (PR, then automation)

Change `infra/environments/*` on a branch. CI plans both stacks. Merge to `main` so `CD: main` applies Terraform (staging before staging deploy; prod after staging verify). Do not apply these stacks from a laptop unless a human explicitly asks.

Env Terraform writes Easy Auth `AAD_CLIENT_ID` / `AAD_CLIENT_SECRET` onto the SWA from the Entra app. After apply, replace `ALLOWED-USER-IDS` in `kv-wcp-shared` with workforce Entra object IDs (still `REPLACE_ME` until you do) and re-apply so the first staff login can bootstrap a Super Administrator. Terraform sets SWA `STRIPE_WEBHOOK_SECRET` from `STRIPE-WEBHOOK-SECRET` in the env Key Vault, so store the signing secret there and re-apply; until then webhooks return 503. Create the Stripe webhook endpoint in the Dashboard (test for staging, live for prod) pointing at `https://<swa-host>/api/stripeWebhook` with events `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`, `refund.failed`, `charge.dispute.created`, `charge.dispute.funds_withdrawn`, `charge.dispute.funds_reinstated`, and `charge.dispute.closed` (plus `invoice.paid` only while legacy Stripe Invoices are still open). Rent charges and balances live in Azure SQL; Stripe only processes the portal payments. Staging has `RENT_PAYMENTS_ENABLED=true`; prod stays false until go-live.

## 3. External ID

Create a customer tenant. Register an app with redirect URIs `https://<swa>/.auth/login/externalid/callback`. Enable email + Google/Apple/Microsoft and self-service password reset. Put the client id/secret in `kv-wcp-shared`. Update `public/staticwebapp.config.json` well-known URL to the CIAM issuer when the tenant exists.

## 4. Domain

Point `test.westcherokee.com` at staging and `westcherokee.com` at prod. See [dns-and-domain.md](runbooks/dns-and-domain.md).
