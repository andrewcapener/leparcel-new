import { pgTable, text, integer, boolean, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core'

/**
 * Postgres schema — a faithful subset of docs/03-DATA-MODEL.md, run on
 * Supabase in production and any Postgres locally (DATABASE_URL).
 *
 * Timestamp convention: columns the app writes (show dates, deadlines,
 * paid_at…) are ISO-8601 strings in text columns, exactly as the app
 * produces them, so the SQLite-era call sites work unchanged. Columns the
 * database fills (created_at, submitted_at…) are timestamptz with a
 * defaultNow(), read back as strings. Both parse with new Date() and render
 * through src/lib/dates.ts in America/Los_Angeles (CLAUDE.md rule 8).
 */

const dbNow = (name: string) =>
  timestamp(name, { withTimezone: true, mode: 'string' }).notNull().defaultNow()

/* ───────────────────────── shows ─────────────────────────
 * NOTHING is hardcoded. Dates, prices, capacity, commission,
 * and the application window all live here (CLAUDE.md rule 6).
 */
export const shows = pgTable('shows', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  numeral: text('numeral').notNull(),            // "XXII"
  name: text('name').notNull(),                  // "Fall 2026"
  season: text('season', { enum: ['spring', 'fall'] }).notNull(),
  year: integer('year').notNull(),

  venueName: text('venue_name').notNull(),
  venueAddress: text('venue_address').notNull(),

  startsOn: text('starts_on').notNull(),         // ISO date, America/Los_Angeles
  endsOn: text('ends_on').notNull(),
  hoursNote: text('hours_note').notNull().default(''),

  // Load-in and take-down are prose, not dates: they move with the venue and
  // the staff edit them at /admin/show. Never hardcode them in a page.
  loadInNote: text('load_in_note').notNull().default(''),
  // Outside runs on its own clock: an outdoor maker books a single day and
  // sets up the morning of it, so the indoor note (the evening before the
  // doors open, in staggered slots) is not merely imprecise for them, it names
  // a day most of them are not there. Confirmed by Drew, 6 Sep 2026.
  outdoorLoadInNote: text('outdoor_load_in_note').notNull().default(''),
  // The staggered arrival slots offered on the application, comma separated,
  // e.g. "1-3pm, 3-5pm, 5-7pm". On the Show record because the load-in window
  // moves with the venue (CLAUDE.md rule 6) and staff edit it at /admin/show.
  loadInSlots: text('load_in_slots').notNull().default(''),
  takedownNote: text('takedown_note').notNull().default(''),

  applicationsOpenAt: text('applications_open_at').notNull(),
  applicationsCloseAt: text('applications_close_at').notNull(),
  rosterAnnouncedOn: text('roster_announced_on').notNull(),
  /* When a maker might actually hear, which is not when the roster is public.
     Elise: "you may hear from us as early as Sept 21 or as late as Sep 24."
     Nullable: with neither set the thank-you screen makes no promise, which is
     right for a show whose jury is not scheduled yet. */
  decisionsFromOn: text('decisions_from_on'),
  decisionsToOn: text('decisions_to_on'),

  // money is integer cents, always
  commissionBps: integer('commission_bps').notNull().default(2000),   // 20.00%
  /* One deadline for every maker, whenever they were accepted. Null keeps the
     old rolling behaviour. paymentWindowHours stays on as the floor. */
  paymentDueAt: text('payment_due_at'),
  paymentWindowHours: integer('payment_window_hours').notNull().default(48),
  /* How an accepted maker may pay. Policy, so it lives here and is edited at
     /admin/show rather than hardcoded (rule 6). Under `bank_only` the payment
     window means "start your transfer by", not "be paid by": ACH settles in
     about four business days, which is longer than the window. */
  paymentMethods: text('payment_methods', {
    enum: ['card_and_bank', 'bank_only', 'card_only'],
  }).notNull().default('card_and_bank'),
  /* Whether a jury decision mails the maker. Off means staff write their own
     acceptance and paste the payment link into it (0032). Never defaults on:
     one forgotten checkbox would mail the whole roster. */
  decisionEmails: text('decision_emails', { enum: ['on', 'off'] }).notNull().default('off'),
  /* The receipt, separate from the acceptance email. The team write the warm
     one; this is the space, the fee, the deadline and a button. */
  paymentEmail: text('payment_email', { enum: ['on', 'off'] }).notNull().default('off'),
  /* Whether makers are asked to set up how they get PAID. Off until Connect is
     live on the Stripe account and the booth fee window has closed: during the
     fee window that ask competes with the one that has a deadline, and Stripe
     wants a Social Security number for it. Everything behind this is built;
     the switch is the date, not the decision. */
  payoutSetup: text('payout_setup', { enum: ['on', 'off'] }).notNull().default('off'),

  /* The Google Sheet the live payment tabs are written into, as an id rather
     than a share link. Empty means nobody has connected one and nothing is
     pushed. Set by /admin/sheet; see src/server/modules/roster/sheet-push.ts. */
  paymentSheetId: text('payment_sheet_id'),
  /* Venmo and Zelle, shown on the booking's own page and never in an email.
     Blank means the option is not offered, which is how it ships: no handle is
     invented in code. These payments are manual, so staff press Mark paid. */
  venmoHandle: text('venmo_handle').notNull().default(''),
  zelleContact: text('zelle_contact').notNull().default(''),
  /** The name Zelle has registered against that contact, needed only to draw
   *  the code. Theirs is "MERMADE MARKET LLC Accounts", not the market name. */
  zelleName: text('zelle_name').notNull().default(''),

  /* Onboarding call times, one option per line, per track. The two lists are
     independent because the times are: Hillary's outdoor slots exist and the
     indoor ones do not yet. An empty list hides the question for that track
     rather than asking it with nothing to choose. */
  onboardingSlotsIndoor: text('onboarding_slots_indoor').notNull().default(''),
  onboardingSlotsOutdoor: text('onboarding_slots_outdoor').notNull().default(''),
  /* When the item list is wanted. Indoor only, because Mermade rings those
     sales; an outdoor maker runs their own register and is never asked. */
  inventoryDueAt: text('inventory_due_at'),

  indoorCapacity: integer('indoor_capacity').notNull().default(80),
  outdoorCapacity: integer('outdoor_capacity').notNull().default(30),

  isActive: boolean('is_active').notNull().default(false),
  createdAt: dbNow('created_at'),
})

/* ───────────────────── space types (priced inventory) ───────────────────── */
export const spaceTypes = pgTable('space_types', {
  id: text('id').primaryKey(),
  showId: text('show_id').notNull().references(() => shows.id),
  track: text('track', { enum: ['indoor', 'outdoor'] }).notNull(),
  code: text('code').notNull(),                  // "IN-3x6"
  label: text('label').notNull(),                // "3x6", the name staff and returning makers use
  // "6ft wide, 3ft deep". Its own field because it is a fact about the space
  // and the description is advice about it, and the two are shown differently:
  // the size sits under the name as a subheading, the advice in its own
  // column. They were one string, which meant a page could show the size or
  // the advice but never both.
  dimensions: text('dimensions').notNull().default(''),
  description: text('description').notNull().default(''),
  priceCents: integer('price_cents').notNull(),
  capacity: integer('capacity').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  // Withdrawn spaces are deactivated, never deleted: an application that chose
  // one still has to resolve its space. The boutique footprint was pulled on
  // 5 Sep 2026 and this is what keeps it off the form.
  isActive: boolean('is_active').notNull().default(true),
}, (t) => [uniqueIndex('space_types_show_code').on(t.showId, t.code)])

/* ───────────────────── add-ons (priced extras) ─────────────────────
 * docs/03-DATA-MODEL.md §6 — "kills the 'prices live in prose' problem".
 * A null track means the add-on is offered to both. Prices are the ones
 * the market has actually charged (share a space $100, endcap $40 indoor
 * and $60 outdoor, a Mermade tent $100).
 */
export const addOns = pgTable('add_ons', {
  id: text('id').primaryKey(),
  showId: text('show_id').notNull().references(() => shows.id),
  track: text('track', { enum: ['indoor', 'outdoor'] }),   // null = both
  code: text('code').notNull(),                  // 'SHARE' | 'ENDCAP' | 'TENT_10X10'
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  priceCents: integer('price_cents').notNull(),
  maxQty: integer('max_qty').notNull().default(1),
  isLimited: boolean('is_limited').notNull().default(false),
  // How many exist for the show. NULL is uncapped, which is every add-on that
  // predates priority placement. `isLimited` renders the word "limited" on the
  // form; this is the number staff can actually count against. For an outdoor
  // add-on the cap is per day, since each day is its own space type.
  capacity: integer('capacity'),
  sortOrder: integer('sort_order').notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
}, (t) => [uniqueIndex('add_ons_show_code').on(t.showId, t.code)])

/* ───────────────────────── vendors ─────────────────────────
 * Persistent across shows. An application belongs to a vendor.
 */
export const vendors = pgTable('vendors', {
  id: text('id').primaryKey(),
  shopName: text('shop_name').notNull(),
  legalName: text('legal_name'),
  contactName: text('contact_name').notNull(),
  email: text('email').notNull(),
  phone: text('phone').notNull().default(''),
  website: text('website'),
  instagram: text('instagram').notNull().default(''),
  city: text('city').notNull().default(''),
  // Elise mails flyers to accepted makers, so the address has to be postable.
  postalCode: text('postal_code').notNull().default(''),
  state: text('state').notNull().default('CA'),
  vendorCode: text('vendor_code'),               // "MM07" — assigned at acceptance
  /* Stripe Connect: how this maker gets paid, and Stripe's own verdict on
     whether money can actually leave. On the vendor, not the booking: they
     set it up once and it holds for every show after. */
  stripeAccountId: text('stripe_account_id'),
  payoutsEnabled: boolean('payouts_enabled').notNull().default(false),
  chargesEnabled: boolean('charges_enabled').notNull().default(false),
  /** What Stripe is still waiting for, as a JSON array of its own field
   *  names, so a maker is told what to go and do rather than "restricted". */
  connectRequirements: text('connect_requirements').notNull().default('[]'),
  connectDisabledReason: text('connect_disabled_reason'),
  connectUpdatedAt: text('connect_updated_at'),
  /** Whose account this maker is paid through, when it is not their own.
   *  stripe_account_id still carries the id that does the work; this records
   *  that it belongs to somebody else, and to whom. */
  payoutsViaVendorId: text('payouts_via_vendor_id'),

  showsAttended: integer('shows_attended').notNull().default(0),
  isFlagged: boolean('is_flagged').notNull().default(false),
  flagReason: text('flag_reason'),
  createdAt: dbNow('created_at'),
}, (t) => [uniqueIndex('vendors_email').on(t.email)])

export const CATEGORIES = [
  'Jewelry', 'Apparel', 'Home', 'Ceramics', 'Paper/Art', 'Bath & Body',
  'Kids', 'Candles', 'Leather', 'Vintage', 'Treats', 'Plants', 'Other',
] as const
export type Category = (typeof CATEGORIES)[number]

export const APPLICATION_STATUSES = [
  'new', 'under_review', 'shortlist', 'accepted', 'waitlist', 'declined',
] as const
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number]

/* ─────────────────────── applications ─────────────────────── */
export const applications = pgTable('applications', {
  id: text('id').primaryKey(),
  showId: text('show_id').notNull().references(() => shows.id),
  vendorId: text('vendor_id').notNull().references(() => vendors.id),

  track: text('track', { enum: ['indoor', 'outdoor', 'both'] }).notNull(),
  spaceTypeId: text('space_type_id').references(() => spaceTypes.id),
  // Every space the maker checked, as a JSON array of space_type ids. The
  // primary (first) one is what acceptance books; most makers check one,
  // outdoor makers often check several days, and roughly one in a hundred
  // wants both tracks.
  requestedSpaceIds: text('requested_space_ids').notNull().default('[]'),
  // Add-on codes the maker asked for, as a JSON array. A request, not a
  // sale: limited add-ons (endcaps) are granted at booking, and the money
  // only becomes real on the booking.
  requestedAddons: text('requested_addons').notNull().default('[]'),
  // Which load-in slots an indoor maker can make, as a JSON array of the
  // slot labels on the Show record. Load-in is staggered so a hundred shops
  // do not arrive at once; the old form asked this and ours had stopped, so
  // staff were assigning arrival times with nothing to assign them from.
  // Outdoor makers set up their own tent on their own day and are not asked.
  loadInSlots: text('load_in_slots').notNull().default('[]'),
  // Wants a place on the pre-show Zoom call about building a space that
  // sells. Mostly first-timers take it, but both tracks are offered it and
  // returning makers join too, so it is not gated on anything. The call dates
  // are set about a month out, long after this is asked, so the application
  // collects the interest and staff schedule from the list.
  wantsOnboardingCall: boolean('wants_onboarding_call').notNull().default(false),

  category: text('category').notNull(),
  secondaryCategories: text('secondary_categories').notNull().default('[]'), // JSON
  description: text('description').notNull(),
  priceLowCents: integer('price_low_cents').notNull(),
  priceHighCents: integer('price_high_cents').notNull(),

  // the questions the audit says to add now
  madeByYou: text('made_by_you', {
    enum: ['all', 'mostly_sourced_components', 'curate_resell'],
  }).notNull(),
  usesAiArtwork: boolean('uses_ai_artwork').notNull().default(false),
  // '', '25' or '50'. How many printed flyers they want if they are accepted.
  flyersWanted: text('flyers_wanted').notNull().default(''),
  isMlm: boolean('is_mlm').notNull().default(false),

  // compliance — closes audit §1.1 / §1.3
  // Whether they have a California seller's permit, asked on the application
  // of outdoor makers only. Not the number: the number is paperwork nobody has
  // to hand while they are applying, and it is collected after acceptance.
  // This is the planning signal, so staff know before the jury sits how many
  // 410-D declarations they will be chasing. 'unsure' is a real answer and
  // the most useful one, because it names who needs help.
  permitStatus: text('permit_status', { enum: ['have', 'occasional', 'unsure'] }),
  sellerPermit: text('seller_permit').notNull().default(''),
  occasionalSeller: boolean('occasional_seller').notNull().default(false),
  hasCoi: boolean('has_coi').notNull().default(false),

  photos: text('photos').notNull().default('[]'),  // JSON array of paths
  /** Staff's chosen square, overriding the maker's first photo. Null means
   *  use what they uploaded. Never overwrites `photos`. */
  thumbnailUrl: text('thumbnail_url'),
  /** Where this maker's tile sends a shopper, when staff need it somewhere
   *  other than the website or Instagram she gave us. An override: null
   *  falls back to her own answer, which is never written over. */
  linkUrl: text('link_url'),

  status: text('status').notNull().default('new'),
  submittedAt: dbNow('submitted_at'),
  /** Where they came from: "meta/paid/fall26_applications/warm", or ''.
   *  Attacker-controlled, so src/lib/attribution.ts strips it first. */
  attribution: text('attribution').notNull().default(''),

  // jury record
  scoreQuality: integer('score_quality'),
  scoreOriginality: integer('score_originality'),
  scoreBrand: integer('score_brand'),
  scoreFit: integer('score_fit'),
  juryNotes: text('jury_notes').notNull().default(''),
  decidedAt: text('decided_at'),
  decidedBy: text('decided_by'),
  declineReason: text('decline_reason'),

  termsVersion: text('terms_version').notNull().default('2026.1'),
  signedName: text('signed_name').notNull().default(''),
}, (t) => [
  index('applications_show_status').on(t.showId, t.status),
  uniqueIndex('applications_show_vendor').on(t.showId, t.vendorId),
])

/* ─────────────────────── bookings ───────────────────────
 * Created on acceptance. commission_bps is SNAPSHOTTED here and
 * immutable (CLAUDE.md rule 6) — changing the show rate later must
 * never retroactively change what a maker was promised.
 */
export const bookings = pgTable('bookings', {
  id: text('id').primaryKey(),
  showId: text('show_id').notNull().references(() => shows.id),
  vendorId: text('vendor_id').notNull().references(() => vendors.id),
  applicationId: text('application_id').notNull().references(() => applications.id),
  spaceTypeId: text('space_type_id').notNull().references(() => spaceTypes.id),

  vendorCode: text('vendor_code').notNull(),      // "MM07"
  priceCents: integer('price_cents').notNull(),          // the space, before extras
  /* Bumped whenever staff correct the price. Stripe rejects a reused
     idempotency key whose parameters changed, and correcting a price changes
     the line items, so this is what makes the next Checkout call new work
     rather than a replay of the old answer. */
  priceVersion: integer('price_version').notNull().default(1),
  /* The maker's own word that they sent a Venmo or Zelle. Never a payment and
     never marks anything paid: it holds the space off the release list and
     tells staff which one to go looking for. */
  saidSentAt: text('said_sent_at'),
  saidSentVia: text('said_sent_via'),
  addonsCents: integer('addons_cents').notNull().default(0),
  commissionBps: integer('commission_bps').notNull(),   // immutable snapshot

  /* `payment_processing` is ACH in flight. Bank transfer is a delayed
     notification method: Stripe's own docs say a payment "typically takes 4
     business days to arrive", which is longer than the 48 hour window a maker
     is given. So a booking whose transfer has been initiated HOLDS the space
     and is exempt from forfeit, and only moves to confirmed when the money
     actually lands. Without this state, offering bank transfer at all would be
     a trap: the maker pays on time and loses their space anyway. */
  status: text('status', {
    enum: ['awaiting_payment', 'payment_processing', 'confirmed', 'forfeited', 'cancelled'],
  }).notNull().default('awaiting_payment'),
  paymentDueAt: text('payment_due_at').notNull(),
  paidAt: text('paid_at'),
  /* Which of the four routes the money took: 'card' | 'bank' | 'venmo' |
     'zelle' | 'other'. Stripe's two are written only by the verified webhook
     (rule 5); the manual two by staff pressing Mark paid, defaulting to what
     the maker said when they pressed "I have sent it". Null means the route
     was never recorded, which is every booking paid before this column, and
     the roster prints that rather than guessing.
     See src/server/modules/payments/paid-via.ts. */
  paidVia: text('paid_via'),

  /* The link staff paste into an email they wrote. Addresses one booking and
     opens one page: the invoice and a Pay button, never the account. */
  payToken: text('pay_token'),
  /* Who told this maker, and when. With no automated acceptance email this is
     the only record that anybody was contacted, and the forfeit path releases
     unpaid spaces whether or not they were. */
  linkSentAt: text('link_sent_at'),
  linkSentBy: text('link_sent_by'),
  /** Which onboarding call time this maker chose, verbatim from the list. */
  onboardingSlot: text('onboarding_slot'),
  /** When the booth fee email went out. Stops a re-accept sending a second. */
  feeEmailAt: text('fee_email_at'),

  /* Stripe. The session is where the maker was sent, the intent is what
     actually charged, and amountPaidCents is what Stripe says arrived rather
     than what we believe we asked for: keeping the received amount separate is
     what turns a short or altered payment into a visible mismatch instead of a
     booking that quietly reads as paid. Both ids are uniquely indexed so a
     webhook naming one finds exactly one booking. */
  stripeSessionId: text('stripe_session_id'),
  /** Set means they hold their space but are not listed on /makers. Null is
   *  listed, which is what every booking was before this column existed. */
  /** Where they sit on /makers. Null sorts last, then by the old default. */
  lineupOrder: integer('lineup_order'),
  /** When the maker said their item list was final. Not a lock: they can
   *  still change it, and the Show's inventoryDueAt is what ends it. It is
   *  what crosses the row off their to-do list, which typing one line should
   *  never have done. */
  inventorySubmittedAt: text('inventory_submitted_at'),
  inventorySubmittedBy: text('inventory_submitted_by'),
  lineupHiddenAt: text('lineup_hidden_at'),
  lineupHiddenBy: text('lineup_hidden_by'),
  lineupHiddenReason: text('lineup_hidden_reason'),
  stripePaymentIntentId: text('stripe_payment_intent_id'),
  amountPaidCents: integer('amount_paid_cents'),

  createdAt: dbNow('created_at'),
}, (t) => [
  uniqueIndex('bookings_show_vendor_code').on(t.showId, t.vendorCode),
  index('bookings_show_status').on(t.showId, t.status),
])

/* Extras actually bought, with the price snapshotted at booking time —
 * same reasoning as commission_bps. docs/03-DATA-MODEL.md §6. */
export const bookingAddons = pgTable('booking_addons', {
  id: text('id').primaryKey(),
  bookingId: text('booking_id').notNull().references(() => bookings.id),
  addOnId: text('add_on_id').notNull().references(() => addOns.id),
  qty: integer('qty').notNull().default(1),
  priceCents: integer('price_cents').notNull(),   // snapshot
  /** Null means the add-on counts. Never deleted (rule 3). */
  voidedAt: text('voided_at'),
  voidedBy: text('voided_by'),
  voidReason: text('void_reason'),
}, (t) => [index('booking_addons_booking').on(t.bookingId)])

/**
 * Things added to or taken off a booking after it was made.
 *
 * A second day, a corner, priority placement, a smaller booth. The fee on the
 * booking is the space; this is everything that happened since. Signed cents,
 * voided rather than deleted, and never able to change payment status.
 * See drizzle/0045_booking-charges.sql.
 */
/**
 * Every space a booking occupies. Outdoors, a space is a day.
 *
 * `priceCents` null means the space is covered by the fee already on the
 * booking: that is what the day the booking was made for carries, and what
 * every row backfilled by 0055 carries. A number is an added space that costs
 * extra and shows as its own line on the invoice.
 *
 * What a maker has ACCESS to and what she was INVOICED are separate on
 * purpose. Adding a day at no charge is a normal thing to do.
 */
export const bookingSpaces = pgTable('booking_spaces', {
  id: text('id').primaryKey(),
  bookingId: text('booking_id').notNull().references(() => bookings.id),
  spaceTypeId: text('space_type_id').notNull().references(() => spaceTypes.id),
  /** Null is "already paid for by the booking fee". */
  priceCents: integer('price_cents'),
  createdAt: dbNow('created_at'),
  createdBy: text('created_by').notNull().default('staff'),
  /** Where this maker-day sits on /makers, and whether it shows at all.
   *  Per SPACE, so a maker outdoors three days can be placed and held back
   *  one day at a time. bookings.lineupHiddenAt still hides her everywhere. */
  lineupOrder: integer('lineup_order'),
  lineupHiddenAt: text('lineup_hidden_at'),
  lineupHiddenBy: text('lineup_hidden_by'),
  lineupHiddenReason: text('lineup_hidden_reason'),
  /** Null means the space counts. Never deleted (rule 3). */
  voidedAt: text('voided_at'),
  voidedBy: text('voided_by'),
  voidReason: text('void_reason'),
}, (t) => [index('booking_spaces_booking').on(t.bookingId)])

/**
 * A maker's item list, as the register needs it.
 *
 * One row is a KIND of goods at a price, not a SKU and not stock: Hillary's
 * own example is "Maps: $5 or buy 2/$8", and a maker with forty stickers at
 * $7 writes one row. Short enough that somebody fills it in, which is the
 * only property that matters here.
 *
 * On the booking, so it is scoped to a show (rule 6).
 */
export const inventoryItems = pgTable('inventory_items', {
  id: text('id').primaryKey(),
  bookingId: text('booking_id').notNull().references(() => bookings.id),
  /** What a shopper would call it. */
  label: text('label').notNull(),
  priceCents: integer('price_cents').notNull(),
  /** The multi-buy: 2 and 800 is "buy 2/$8". Both null or both set. */
  bundleQty: integer('bundle_qty'),
  bundleCents: integer('bundle_cents'),
  /** For the register, never for shoppers. */
  note: text('note'),
  /** The maker's own order, so their list reads back as they wrote it. */
  sortOrder: integer('sort_order'),
  createdAt: dbNow('created_at'),
  createdBy: text('created_by').notNull().default('maker'),
  updatedAt: text('updated_at'),
  /** Null means the line counts. Never deleted (rule 3), so the list can be
   *  read back as it stood the day it locked. */
  voidedAt: text('voided_at'),
  voidedBy: text('voided_by'),
  voidReason: text('void_reason'),
}, (t) => [index('inventory_items_booking').on(t.bookingId)])

/**
 * The multi-buys on one line, one row each.
 *
 * The item is the product and carries the single price; these are its other
 * variants. 0058 held one, in two columns on the item, which could not
 * express "2 for $15 and 3 for $20" at all.
 */
export const inventoryBreaks = pgTable('inventory_breaks', {
  id: text('id').primaryKey(),
  itemId: text('item_id').notNull().references(() => inventoryItems.id, { onDelete: 'cascade' }),
  /** How many. Always two or more; one of something is its own price. */
  qty: integer('qty').notNull(),
  /** What the lot costs, in integer cents (rule 1). */
  priceCents: integer('price_cents').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
}, (t) => [index('inventory_breaks_item').on(t.itemId)])

export const bookingCharges = pgTable('booking_charges', {
  id: text('id').primaryKey(),
  bookingId: text('booking_id').notNull().references(() => bookings.id),
  /** What the maker reads on their invoice. */
  description: text('description').notNull(),
  /** Signed: positive is owed, negative comes off. Integer cents (rule 1). */
  amountCents: integer('amount_cents').notNull(),
  reason: text('reason').notNull().default(''),
  createdAt: dbNow('created_at'),
  createdBy: text('created_by').notNull().default('staff'),
  /** Null means the line counts. Never deleted (rule 3). */
  voidedAt: text('voided_at'),
  voidedBy: text('voided_by'),
  voidReason: text('void_reason'),
}, (t) => [index('booking_charges_booking').on(t.bookingId)])

/* ─────────────────────── audit log ───────────────────────
 * CLAUDE.md rule 3 — every state change that touches money or a
 * maker's standing is logged with actor, before, after, reason.
 */
/**
 * Every Stripe webhook we have seen, keyed on Stripe's own event id.
 *
 * Webhooks are the source of truth for payment state (CLAUDE.md rule 5) and
 * Stripe delivers at least once, not exactly once: a slow response, a deploy
 * mid-delivery, or a manual resend all replay the same event. The id is the
 * primary key, so a replay conflicts and does nothing. Without this a retried
 * webhook confirms a booking twice and writes two audit rows for one payment.
 *
 * `payload` is a trimmed summary, never the raw object and never anything
 * card-shaped (rule 9). `processedAt` stays null on an event we recorded but
 * could not finish, which is exactly the list a person needs to look at.
 */
export const stripeEvents = pgTable('stripe_events', {
  id: text('id').primaryKey(),
  type: text('type').notNull(),
  bookingId: text('booking_id').references(() => bookings.id),
  payload: text('payload').notNull().default(''),
  receivedAt: dbNow('received_at'),
  processedAt: timestamp('processed_at', { withTimezone: true, mode: 'string' }),
  error: text('error'),
}, (t) => [
  index('stripe_events_booking').on(t.bookingId),
])

export const auditLog = pgTable('audit_log', {
  id: text('id').primaryKey(),
  entity: text('entity').notNull(),           // 'application' | 'booking'
  entityId: text('entity_id').notNull(),
  action: text('action').notNull(),           // 'status_change' | 'accept' | ...
  actor: text('actor').notNull(),
  before: text('before'),                     // JSON
  after: text('after'),                       // JSON
  reason: text('reason').notNull().default(''),
  at: dbNow('at'),
}, (t) => [index('audit_entity').on(t.entity, t.entityId)])

/* ─────────────────────── email outbox ───────────────────────
 * Every message the system sends is recorded here — the audit trail
 * behind /admin/outbox. Delivery itself is Resend (see mail() in
 * src/app/actions.ts); the row is written whether or not sending is
 * configured.
 */
export const emailOutbox = pgTable('email_outbox', {
  id: text('id').primaryKey(),
  toEmail: text('to_email').notNull(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  template: text('template').notNull(),
  deliveryStatus: text('delivery_status').notNull().default('logged'), // 'logged' | 'sent' | 'failed' | 'cancelled'
  deliveryDetail: text('delivery_detail').notNull().default(''),
  /** The provider's own id, which is the only handle that can cancel a
   *  scheduled message. See drizzle/0044_outbox-provider-id.sql. */
  providerId: text('provider_id'),
  sentAt: dbNow('sent_at'),
})

/* ─────────────────────── Google Sheets sync ───────────────────────
 * One row per application, so a submission that could not reach the
 * owner's Sheet is queued rather than lost. The application is the unit
 * and its id is the primary key, which makes the record itself the
 * idempotency guard: an application has exactly one sync, retried in
 * place. Written by src/server/modules/sheets/*.
 *
 * last_error is redacted before it is stored — never an address, a phone
 * number, a URL that carries a secret, or key material (CLAUDE.md rule 9).
 */
export const sheetSyncs = pgTable('sheet_syncs', {
  applicationId: text('application_id').primaryKey().references(() => applications.id),
  status: text('status', { enum: ['pending', 'sent', 'failed'] }).notNull().default('pending'),
  transport: text('transport').notNull().default(''),   // 'sheets_api' | 'apps_script'
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error').notNull().default(''),
  lastAttemptAt: text('last_attempt_at'),
  nextAttemptAt: text('next_attempt_at'),
  sentAt: text('sent_at'),
  createdAt: dbNow('created_at'),
}, (t) => [index('sheet_syncs_status').on(t.status)])

/* ─────────────────────── newsletter ─────────────────────── */
/**
 * The mailing list, held here first and pushed to Drip second.
 *
 * That order is the whole point. Drip is where the list is sent from today
 * and Drew wants off it; if an address only ever landed in Drip, leaving
 * would mean an export and a prayer. Holding it ourselves makes the
 * migration a deleted function.
 *
 * drip_status exists because of sheet_syncs, which failed silently from
 * launch day because nothing recorded the failure. A push with no state
 * cannot be audited, retried or counted.
 */
export const subscribers = pgTable('subscribers', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  source: text('source').notNull().default('home'),
  createdAt: dbNow('created_at'),
  /** 'pending' | 'sent' | 'failed' | 'skipped' (no Drip configured). */
  dripStatus: text('drip_status').notNull().default('pending'),
  /** Redacted: never an address, never key material (CLAUDE.md rule 9). */
  dripError: text('drip_error').notNull().default(''),
  dripSyncedAt: text('drip_synced_at'),
}, (t) => [index('subscribers_drip_status').on(t.dripStatus)])

export type Show = typeof shows.$inferSelect
export type SpaceType = typeof spaceTypes.$inferSelect

/* ─────────────────────── payouts ───────────────────────
 * What we actually paid a maker, frozen at the moment we paid it.
 *
 * A statement is recomputed from Shopify every time it is read, which is
 * right for a statement and wrong for a payment. Shopify stops serving the
 * order detail sixty days out, so Fall 2026's statements stop being
 * reproducible around 14 January. A payout therefore copies every figure the
 * statement showed when somebody pressed the button, and nothing afterwards
 * recomputes it: this row says what left the bank, not what the orders now
 * say it should have been.
 *
 * Voided and superseded, never deleted (rule 3). See drizzle/0062_payouts.sql
 * for the full reasoning and for the CHECK constraints that make the database
 * refuse a split that does not add up.
 */
export const payouts = pgTable('payouts', {
  id: text('id').primaryKey(),
  showId: text('show_id').notNull().references(() => shows.id),
  bookingId: text('booking_id').notNull().references(() => bookings.id),
  vendorId: text('vendor_id').notNull().references(() => vendors.id),

  /** Snapshots, so a renamed shop still reads correctly against its money. */
  vendorCode: text('vendor_code').notNull().default(''),
  shop: text('shop').notNull().default(''),

  version: integer('version').notNull().default(1),
  status: text('status', {
    enum: ['draft', 'sending', 'paid', 'failed', 'void'],
  }).notNull().default('draft'),

  /* StatementTotals, field for field, so the snapshot and the live
     calculation can be compared without translating between them. */
  grossCents: integer('gross_cents').notNull(),
  discountsCents: integer('discounts_cents').notNull().default(0),
  refundsCents: integer('refunds_cents').notNull().default(0),
  netSalesCents: integer('net_sales_cents').notNull(),
  commissionBps: integer('commission_bps').notNull(),
  commissionCents: integer('commission_cents').notNull(),
  netCents: integer('net_cents').notNull(),
  deductionsCents: integer('deductions_cents').notNull().default(0),
  creditsCents: integer('credits_cents').notNull().default(0),
  payoutCents: integer('payout_cents').notNull(),
  itemsSold: integer('items_sold').notNull().default(0),
  orders: integer('orders').notNull().default(0),

  /** Only 'stripe' ever carries a transfer id. The rest are what a person
   *  did with their phone and then told us about. */
  paidVia: text('paid_via', {
    enum: ['stripe', 'venmo', 'zelle', 'check', 'other'],
  }).notNull().default('stripe'),
  /** The Connect account as it stood when we sent. Copied and not joined: if
   *  the vendor later repoints, this still says where the money went. */
  destinationAccountId: text('destination_account_id'),
  stripeTransferId: text('stripe_transfer_id'),
  failureReason: text('failure_reason'),

  supersededBy: text('superseded_by'),
  note: text('note').notNull().default(''),
  actor: text('actor').notNull().default(''),

  snapshotAt: dbNow('snapshot_at'),
  sentAt: timestamp('sent_at', { withTimezone: true, mode: 'string' }),
  paidAt: timestamp('paid_at', { withTimezone: true, mode: 'string' }),
  voidedAt: timestamp('voided_at', { withTimezone: true, mode: 'string' }),
  createdAt: dbNow('created_at'),
}, (t) => [
  index('payouts_show_status').on(t.showId, t.status),
])

export type AddOn = typeof addOns.$inferSelect
export type Vendor = typeof vendors.$inferSelect
export type Application = typeof applications.$inferSelect
export type Booking = typeof bookings.$inferSelect
export type SheetSync = typeof sheetSyncs.$inferSelect
export type Payout = typeof payouts.$inferSelect
