-- What we actually paid a maker, frozen at the moment we paid it.
--
-- Drew, 30 November, the morning payouts were supposed to start: "we had them
-- connect via Stripe Connect so that we could process these all
-- automatically, right?" Thirty-eight of forty did. The onboarding has been
-- live since September and account.updated has been writing payouts_enabled
-- ever since. What was missing was everything after that: nothing in this
-- codebase ever called transfers.create, and there was nowhere to record it
-- if it had.
--
-- The reason this is a table and not a derived number.
--
-- A statement today is recomputed from Shopify on every page load and stored
-- nowhere. That is right for a statement, which should always reflect the
-- orders as they now stand. It is completely wrong for a payment. Shopify's
-- REST API stops serving order detail sixty days out without read_all_orders,
-- so around 14 January 2027 the Fall 2026 statements stop being reproducible
-- at all. Paying $34,913.11 against a number that will not exist in six weeks
-- is how a business ends up unable to answer a maker in February.
--
-- So a payout snapshots its own arithmetic. Every figure the statement showed
-- at the moment somebody pressed the button is copied in here, and nothing
-- afterwards recomputes it. If Shopify is refunded next week the statement
-- moves and this row does not, which is the point: this row says what left
-- the bank.
--
-- Voided and superseded, never deleted or edited (rule 3). A wrong payout
-- gets a void and a version 2, so the history reads as what happened rather
-- than as what we wish had happened.
--
-- paid_via exists because two makers never connected and Drew paid them by
-- Venmo on the 30th. Those are real payouts with no Stripe transfer behind
-- them, and leaving them out would make the totals lie by the amount we
-- actually paid. 'stripe' is the only value that ever carries a transfer id.
--
-- Forward-only and idempotent (rule 11).

CREATE TABLE IF NOT EXISTS payouts (
  id                 text PRIMARY KEY,
  show_id            text NOT NULL REFERENCES shows(id),
  booking_id         text NOT NULL REFERENCES bookings(id),
  vendor_id          text NOT NULL REFERENCES vendors(id),

  -- Snapshot of who, so a renamed shop or a reassigned code still reads
  -- correctly against the money that went out under it.
  vendor_code        text NOT NULL DEFAULT '',
  shop               text NOT NULL DEFAULT '',

  version            integer NOT NULL DEFAULT 1,

  -- draft    · created and read by a person, nothing sent
  -- sending  · handed to Stripe, no webhook back yet
  -- paid     · Stripe says the money moved, or a person recorded a manual send
  -- failed   · Stripe refused it, or reversed it afterwards
  -- void     · superseded by a later version, or cancelled before sending
  status             text NOT NULL DEFAULT 'draft',

  -- The statement, frozen. Mirrors StatementTotals field for field so the
  -- snapshot and the live calculation can be compared without translation.
  gross_cents        integer NOT NULL,
  discounts_cents    integer NOT NULL DEFAULT 0,
  refunds_cents      integer NOT NULL DEFAULT 0,
  net_sales_cents    integer NOT NULL,
  commission_bps     integer NOT NULL,
  commission_cents   integer NOT NULL,
  net_cents          integer NOT NULL,
  deductions_cents   integer NOT NULL DEFAULT 0,
  credits_cents      integer NOT NULL DEFAULT 0,
  payout_cents       integer NOT NULL,
  items_sold         integer NOT NULL DEFAULT 0,
  orders             integer NOT NULL DEFAULT 0,

  -- 'stripe' | 'venmo' | 'zelle' | 'check' | 'other'
  paid_via           text NOT NULL DEFAULT 'stripe',
  -- The Connect account as it stood when we sent. Copied, not joined: if the
  -- vendor later repoints at another account this still says where it went.
  destination_account_id text,
  stripe_transfer_id text,
  failure_reason     text,

  superseded_by      text,
  note               text NOT NULL DEFAULT '',
  actor              text NOT NULL DEFAULT '',

  snapshot_at        timestamptz NOT NULL DEFAULT now(),
  sent_at            timestamptz,
  paid_at            timestamptz,
  voided_at          timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- The arithmetic has to hold in the database too, not only in the module that
-- wrote it. If a future bug ever tries to store a split that does not add up,
-- the insert fails rather than the money being wrong (rule 2).
ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_split_adds_up;
ALTER TABLE payouts ADD CONSTRAINT payouts_split_adds_up
  CHECK (commission_cents + net_cents = net_sales_cents);

ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_net_sales_adds_up;
ALTER TABLE payouts ADD CONSTRAINT payouts_net_sales_adds_up
  CHECK (net_sales_cents = gross_cents - discounts_cents - refunds_cents);

ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_payout_adds_up;
ALTER TABLE payouts ADD CONSTRAINT payouts_payout_adds_up
  CHECK (payout_cents = net_cents + credits_cents + deductions_cents);

-- One live payout per booking. A void may sit beside it, as many as there are
-- versions, but two things that could both send money must never coexist.
CREATE UNIQUE INDEX IF NOT EXISTS payouts_one_live_per_booking
  ON payouts (booking_id) WHERE status <> 'void';

CREATE UNIQUE INDEX IF NOT EXISTS payouts_booking_version
  ON payouts (booking_id, version);

-- Stripe's own id is unique where it exists, so a replayed webhook or a
-- retried send can never produce a second paid row for one transfer.
CREATE UNIQUE INDEX IF NOT EXISTS payouts_transfer_id
  ON payouts (stripe_transfer_id) WHERE stripe_transfer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS payouts_show ON payouts (show_id, status);
