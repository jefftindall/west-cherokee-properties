-- West Cherokee Properties operational schema (Azure SQL).
-- Applied by api/src/lib/sqlStore.js on first connect when tables are missing.

IF OBJECT_ID('dbo.properties', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.properties (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    slug NVARCHAR(64) NOT NULL UNIQUE,
    title NVARCHAR(200) NOT NULL,
    city NVARCHAR(100) NOT NULL,
    state NVARCHAR(8) NOT NULL,
    address NVARCHAR(300) NOT NULL
  );
END;

IF OBJECT_ID('dbo.units', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.units (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    property_id NVARCHAR(64) NOT NULL REFERENCES dbo.properties(id),
    label NVARCHAR(40) NOT NULL,
    bedrooms INT NOT NULL,
    bathrooms INT NOT NULL CONSTRAINT df_units_bathrooms DEFAULT 1,
    UNIQUE (property_id, label)
  );
END;

IF COL_LENGTH('dbo.units', 'bathrooms') IS NULL
BEGIN
  ALTER TABLE dbo.units ADD bathrooms INT NOT NULL CONSTRAINT df_units_bathrooms DEFAULT 1;
END;

IF COL_LENGTH('dbo.units', 'available') IS NULL
BEGIN
  ALTER TABLE dbo.units ADD available BIT NOT NULL CONSTRAINT df_units_available DEFAULT 0;
END;

IF OBJECT_ID('dbo.people', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.people (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    display_name NVARCHAR(200) NOT NULL,
    email NVARCHAR(320) NOT NULL,
    email_key NVARCHAR(320) NOT NULL UNIQUE,
    phone NVARCHAR(40) NULL,
    stripe_customer_id NVARCHAR(64) NULL,
    auto_communications_enabled BIT NOT NULL CONSTRAINT df_people_auto_comms DEFAULT 0
  );
END;

IF COL_LENGTH('dbo.people', 'stripe_customer_id') IS NULL
BEGIN
  ALTER TABLE dbo.people ADD stripe_customer_id NVARCHAR(64) NULL;
END;

IF COL_LENGTH('dbo.people', 'auto_communications_enabled') IS NULL
BEGIN
  ALTER TABLE dbo.people ADD auto_communications_enabled BIT NOT NULL CONSTRAINT df_people_auto_comms DEFAULT 0;
END;

-- Per-channel consent the renter confirmed themselves. Status: NULL (never asked), granted, granted_preview
-- (confirmed while messages were redirected to staff; never valid for live sends), or declined.
-- manual_check_status: accepted (or accepted_preview) when a renter who chose no messages agreed to check their
-- balance and pay on time without notices; NULL otherwise.
-- *_consent_value is the address that was confirmed; consent lapses when the contact on file changes.
IF COL_LENGTH('dbo.people', 'email_consent_status') IS NULL
BEGIN
  ALTER TABLE dbo.people ADD
    email_consent_status NVARCHAR(20) NULL,
    email_consent_value NVARCHAR(320) NULL,
    sms_consent_status NVARCHAR(20) NULL,
    sms_consent_value NVARCHAR(32) NULL,
    manual_check_status NVARCHAR(20) NULL;
END;

IF OBJECT_ID('dbo.consent_requests', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.consent_requests (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    person_id NVARCHAR(64) NOT NULL REFERENCES dbo.people(id),
    token_hash CHAR(64) NOT NULL UNIQUE,
    source NVARCHAR(20) NOT NULL,
    verified_email NVARCHAR(320) NOT NULL CONSTRAINT df_consent_requests_verified_email DEFAULT '',
    created_by NVARCHAR(320) NOT NULL CONSTRAINT df_consent_requests_created_by DEFAULT '',
    expires_at DATETIME2 NOT NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
END;

IF OBJECT_ID('dbo.consent_codes', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.consent_codes (
    request_id NVARCHAR(64) NOT NULL REFERENCES dbo.consent_requests(id),
    channel NVARCHAR(10) NOT NULL,
    code_hash CHAR(64) NOT NULL,
    sent_to NVARCHAR(320) NOT NULL,
    attempts INT NOT NULL CONSTRAINT df_consent_codes_attempts DEFAULT 0,
    sends INT NOT NULL CONSTRAINT df_consent_codes_sends DEFAULT 1,
    last_sent_at DATETIME2 NOT NULL,
    expires_at DATETIME2 NOT NULL,
    PRIMARY KEY (request_id, channel)
  );
END;

-- Append-only record of every choice, with the wording shown (full address filled in).
IF OBJECT_ID('dbo.consent_events', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.consent_events (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    person_id NVARCHAR(64) NOT NULL REFERENCES dbo.people(id),
    request_id NVARCHAR(64) NOT NULL REFERENCES dbo.consent_requests(id),
    channel NVARCHAR(10) NOT NULL,
    decision NVARCHAR(20) NOT NULL,
    contact_value NVARCHAR(320) NOT NULL,
    verified_by NVARCHAR(20) NOT NULL,
    wording_version NVARCHAR(20) NOT NULL,
    wording NVARCHAR(MAX) NOT NULL,
    created_at DATETIME2 NOT NULL
  );
  CREATE INDEX ix_consent_events_person ON dbo.consent_events(person_id, created_at);
END;

IF OBJECT_ID('dbo.office_users', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.office_users (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    user_id NVARCHAR(200) NOT NULL,
    user_details NVARCHAR(320) NULL,
    emails_json NVARCHAR(MAX) NOT NULL DEFAULT '[]',
    roles_json NVARCHAR(MAX) NOT NULL DEFAULT '[]',
    extra_permissions_json NVARCHAR(MAX) NOT NULL DEFAULT '[]',
    denied_permissions_json NVARCHAR(MAX) NOT NULL DEFAULT '[]',
    status NVARCHAR(20) NOT NULL DEFAULT 'active'
  );
END;

IF OBJECT_ID('dbo.applications', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.applications (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    property_slug NVARCHAR(64) NOT NULL,
    full_name NVARCHAR(200) NOT NULL,
    email NVARCHAR(320) NOT NULL,
    phone NVARCHAR(40) NOT NULL,
    desired_move_in DATE NOT NULL,
    household_size INT NOT NULL,
    notes NVARCHAR(MAX) NULL,
    status NVARCHAR(32) NOT NULL,
    person_id NVARCHAR(64) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
END;

IF OBJECT_ID('dbo.leases', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.leases (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    unit_id NVARCHAR(64) NOT NULL REFERENCES dbo.units(id),
    person_id NVARCHAR(64) NOT NULL REFERENCES dbo.people(id),
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    rent_cents INT NOT NULL,
    status NVARCHAR(32) NOT NULL,
    terms_json NVARCHAR(MAX) NULL
  );
  CREATE UNIQUE INDEX ux_leases_one_active_unit
    ON dbo.leases(unit_id)
    WHERE status = 'active';
END;

IF COL_LENGTH('dbo.leases', 'terms_json') IS NULL
BEGIN
  ALTER TABLE dbo.leases ADD terms_json NVARCHAR(MAX) NULL;
END;

IF OBJECT_ID('dbo.invoices', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.invoices (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    lease_id NVARCHAR(64) NOT NULL REFERENCES dbo.leases(id),
    period_start DATE NOT NULL,
    period_end DATE NOT NULL,
    amount_cents INT NOT NULL,
    status NVARCHAR(32) NOT NULL,
    stripe_invoice_id NVARCHAR(64) NULL,
    hosted_invoice_url NVARCHAR(500) NULL,
    receipt_url NVARCHAR(500) NULL
  );
END;

IF OBJECT_ID('dbo.payments', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.payments (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    invoice_id NVARCHAR(64) NOT NULL REFERENCES dbo.invoices(id),
    amount_cents INT NOT NULL,
    stripe_event_id NVARCHAR(64) NULL,
    stripe_payment_intent_id NVARCHAR(64) NULL,
    receipt_url NVARCHAR(500) NULL,
    source NVARCHAR(32) NOT NULL CONSTRAINT df_payments_source DEFAULT 'stripe',
    method NVARCHAR(32) NULL,
    notes NVARCHAR(500) NULL,
    recorded_by NVARCHAR(320) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
END;

IF COL_LENGTH('dbo.payments', 'source') IS NULL
BEGIN
  ALTER TABLE dbo.payments ADD source NVARCHAR(32) NOT NULL CONSTRAINT df_payments_source DEFAULT 'stripe';
END;

IF COL_LENGTH('dbo.payments', 'method') IS NULL
BEGIN
  ALTER TABLE dbo.payments ADD method NVARCHAR(32) NULL;
END;

IF COL_LENGTH('dbo.payments', 'notes') IS NULL
BEGIN
  ALTER TABLE dbo.payments ADD notes NVARCHAR(500) NULL;
END;

IF COL_LENGTH('dbo.payments', 'recorded_by') IS NULL
BEGIN
  ALTER TABLE dbo.payments ADD recorded_by NVARCHAR(320) NULL;
END;

IF OBJECT_ID('dbo.service_requests', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.service_requests (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    person_id NVARCHAR(64) NOT NULL REFERENCES dbo.people(id),
    unit_id NVARCHAR(64) NULL,
    title NVARCHAR(200) NOT NULL,
    details NVARCHAR(MAX) NOT NULL,
    status NVARCHAR(32) NOT NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
END;

-- No longer read or written: the state now comes from communication_log. Kept so no data is dropped.
IF OBJECT_ID('dbo.tenant_communication_state', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.tenant_communication_state (
    lease_id NVARCHAR(64) NOT NULL PRIMARY KEY REFERENCES dbo.leases(id),
    last_sent_date DATE NULL,
    last_message_type NVARCHAR(32) NULL,
    last_invoice_notice_period DATE NULL,
    updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
END;

IF OBJECT_ID('dbo.communication_log', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.communication_log (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    lease_id NVARCHAR(64) NOT NULL REFERENCES dbo.leases(id),
    message_type NVARCHAR(32) NOT NULL,
    sent_date DATE NOT NULL,
    recipient_email NVARCHAR(320) NOT NULL CONSTRAINT df_comm_log_recipient_email DEFAULT '',
    preview BIT NOT NULL CONSTRAINT df_comm_log_preview DEFAULT 0,
    period_start DATE NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    CONSTRAINT ux_comm_log_lease_sent_date_preview UNIQUE (lease_id, sent_date, preview)
  );
END;

-- One message per lease per day, counted separately for preview, so a preview never blocks a live message.
IF OBJECT_ID('dbo.ux_comm_log_lease_sent_date', 'UQ') IS NOT NULL
BEGIN
  ALTER TABLE dbo.communication_log DROP CONSTRAINT ux_comm_log_lease_sent_date;
  ALTER TABLE dbo.communication_log ADD CONSTRAINT ux_comm_log_lease_sent_date_preview UNIQUE (lease_id, sent_date, preview);
END;

IF COL_LENGTH('dbo.communication_log', 'recipient_phone') IS NULL
BEGIN
  ALTER TABLE dbo.communication_log ADD recipient_phone NVARCHAR(32) NULL;
END;

IF COL_LENGTH('dbo.communication_log', 'email_sent') IS NULL
BEGIN
  ALTER TABLE dbo.communication_log ADD email_sent BIT NOT NULL CONSTRAINT df_comm_log_email_sent DEFAULT 0;
END;

IF COL_LENGTH('dbo.communication_log', 'sms_sent') IS NULL
BEGIN
  ALTER TABLE dbo.communication_log ADD sms_sent BIT NOT NULL CONSTRAINT df_comm_log_sms_sent DEFAULT 0;
END;

-- Partial payments: amount applied so far. An invoice is 'paid' only when paid_cents >= amount_cents.
IF COL_LENGTH('dbo.invoices', 'paid_cents') IS NULL
BEGIN
  ALTER TABLE dbo.invoices ADD paid_cents INT NOT NULL CONSTRAINT df_invoices_paid_cents DEFAULT 0;
  -- Dynamic SQL: the whole file runs as one batch, so the new column is not visible to static statements here.
  EXEC('UPDATE dbo.invoices SET paid_cents = amount_cents WHERE status = ''paid''');
END;

-- How the charge was created: scheduler (incl. 3-day lookback) vs staff catch-up (late-fee exempt).
IF COL_LENGTH('dbo.invoices', 'billing_source') IS NULL
BEGIN
  ALTER TABLE dbo.invoices ADD billing_source NVARCHAR(32) NOT NULL CONSTRAINT df_invoices_billing_source DEFAULT 'scheduler';
END;

-- One row per Stripe Checkout Session started from the renter portal. Stripe only processes the payment;
-- allocation to invoices happens in SQL when the session settles.
IF OBJECT_ID('dbo.payment_checkouts', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.payment_checkouts (
    id NVARCHAR(255) NOT NULL PRIMARY KEY,
    lease_id NVARCHAR(64) NOT NULL REFERENCES dbo.leases(id),
    person_id NVARCHAR(64) NOT NULL REFERENCES dbo.people(id),
    amount_cents INT NOT NULL,
    status NVARCHAR(32) NOT NULL,
    stripe_payment_intent_id NVARCHAR(64) NULL,
    unapplied_cents INT NOT NULL CONSTRAINT df_payment_checkouts_unapplied DEFAULT 0,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
  CREATE INDEX ix_payment_checkouts_lease ON dbo.payment_checkouts(lease_id, status);
END;

-- First month billed on this site (YYYY-MM). Empty = the lease start. Earlier months were billed elsewhere.
IF COL_LENGTH('dbo.leases', 'billing_start_month') IS NULL
BEGIN
  ALTER TABLE dbo.leases ADD billing_start_month CHAR(7) NULL;
END;

-- Late fee included in amount_cents. NULL = charge from before this column; the fee is inferred from the amount.
IF COL_LENGTH('dbo.invoices', 'late_fee_cents') IS NULL
BEGIN
  ALTER TABLE dbo.invoices ADD late_fee_cents INT NULL;
END;

IF COL_LENGTH('dbo.invoices', 'late_fee_waived') IS NULL
BEGIN
  ALTER TABLE dbo.invoices ADD late_fee_waived BIT NOT NULL CONSTRAINT df_invoices_late_fee_waived DEFAULT 0;
END;

-- Part of this payment taken back by a staff reversal, refund, or dispute.
IF COL_LENGTH('dbo.payments', 'reversed_cents') IS NULL
BEGIN
  ALTER TABLE dbo.payments ADD reversed_cents INT NOT NULL CONSTRAINT df_payments_reversed_cents DEFAULT 0;
END;

-- History of every correction to a charge or payment. Rows are never updated or deleted.
IF OBJECT_ID('dbo.ledger_adjustments', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.ledger_adjustments (
    id NVARCHAR(64) NOT NULL PRIMARY KEY,
    kind NVARCHAR(32) NOT NULL,
    lease_id NVARCHAR(64) NOT NULL REFERENCES dbo.leases(id),
    invoice_id NVARCHAR(64) NULL REFERENCES dbo.invoices(id),
    payment_id NVARCHAR(64) NULL REFERENCES dbo.payments(id),
    amount_cents INT NOT NULL,
    reason NVARCHAR(500) NOT NULL,
    recorded_by NVARCHAR(320) NOT NULL,
    stripe_payment_intent_id NVARCHAR(64) NULL,
    stripe_key NVARCHAR(255) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
  CREATE INDEX ix_ledger_adjustments_lease ON dbo.ledger_adjustments(lease_id);
  CREATE UNIQUE INDEX ux_ledger_adjustments_stripe_key
    ON dbo.ledger_adjustments(stripe_key)
    WHERE stripe_key IS NOT NULL;
END;

-- Portal payments store checkout:<sessionId>:<invoiceId>, which is longer than the original 64 characters.
IF COL_LENGTH('dbo.payments', 'stripe_event_id') < 510
BEGIN
  ALTER TABLE dbo.payments ALTER COLUMN stripe_event_id NVARCHAR(255) NULL;
END;
