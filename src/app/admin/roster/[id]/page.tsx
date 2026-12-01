import Link from 'next/link'
import { notFound } from 'next/navigation'
import { and, asc, desc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { activeAddOns, activeSpaceTypes } from '@/db/queries'
import {
  addOns, applications, auditLog, bookingAddons, bookingCharges, bookingSpaces, bookings, shows,
  spaceTypes, vendors,
} from '@/db/schema'
import {
  addBoothCharge, cancelBooking, markLinkSent, markPaid, setBoothPrice, setBoothSpace,
  voidBoothCharge,
} from '@/app/actions'
import { voidBoothAddon } from '@/app/admin/roster/void-addon'
import { moveBoothTrack } from '@/app/admin/roster/move-track'
import { setLineupVisibility } from '@/app/admin/roster/lineup'
import { grantBoothSpace, revokeBoothSpace } from '@/app/admin/roster/spaces'
import { resendBoothInvoice } from '@/app/admin/roster/resend'
import { settleBoothBalance } from '@/app/admin/roster/settle'
import { pasteInventoryForMaker } from '@/app/admin/roster/inventory'
import { renameShop } from '@/app/admin/roster/rename'
import { checkPayoutAccount } from '@/app/admin/roster/check-payouts'
import {
  MAX_SHOP, NOTE_MAX, addonNotice, checkNotice, invNotice, nameNotice,
  resendNotice, resendProblem, settleNotice,
} from '@/app/admin/roster/resend-lines'
import { moveNotice, lineupNotice } from '@/server/modules/roster/track'
import {
  connectState, owesPayoutSetup, requirementList, requirementsInPlainWords,
} from '@/server/modules/payments/connect'
import { paymentsConfigured } from '@/server/modules/payments/config'
import { sharePayoutAccount, unsharePayoutAccount } from '@/app/admin/roster/share-payouts'
import { sharedWords } from '@/server/modules/payments/share-payouts'
import { inventoryFor } from '@/server/modules/inventory/read'
import { formatLine } from '@/server/modules/inventory/lines'
import { spaceNotice } from '@/server/modules/roster/spaces'
import { boothInvoice } from '@/server/modules/payments/booth'
import { ledgerFor, standing, standingWords } from '@/server/modules/payments/ledger'
import { holdsSpace, isPaid } from '@/server/modules/payments/booking-status'
import { viaLabel } from '@/server/modules/payments/paid-via'
import { SubmitButton } from '../../Pending'
import { permitState } from '@/server/modules/compliance/permit'
import { thumbnailFor } from '@/server/modules/roster/thumbnail'
import { bpsLabel, usd } from '@/lib/money'
import { fmtDateTime, fmtRange } from '@/lib/dates'
import { siteUrl } from '@/lib/site-url'
import { PayLink } from '../PayLink'
import { PageHead } from '../../ui'
import { chargePresets, dollarsField, presetFill } from './presets'

export const dynamic = 'force-dynamic'

/**
 * One maker, everything about their booth fee, on one screen.
 *
 * Drew, on the roster: "you should be able to click into each maker, and then
 * see everything back there, and adding fees should be so easy, and then you
 * should be able to send other invoices to them after they have paid."
 *
 * The roster is a payment-week triage screen and it is good at that: eighty
 * rows ranked so the ones needing a person come first. It is bad at the other
 * job, which is one maker and one conversation, because every control on it
 * had to fit inside a table cell. Seven of them ended up folded into
 * disclosures a few pixels wide, all labelled "Change".
 *
 * So this page takes the same actions and gives them room. Nothing new
 * happens here: every form posts to the server action the roster already
 * posts to, which is what keeps the audit log, the idempotency bumps and the
 * Stripe session housekeeping identical whichever screen a person used
 * (CLAUDE.md rules 3 and 4).
 *
 * The invoice reads top to bottom: what they owe, then how to change it, then
 * what was taken off and by whom, then every write anybody has made against
 * this booking. Voided lines stay on the page (rule 3): an invoice that
 * quietly loses a row cannot be reconciled against the bank in December.
 */

/** One labelled fact. `n` is the figure column, right aligned and tabular. */
function Row({ k, children, n }: { k: string; children: React.ReactNode; n?: React.ReactNode }) {
  return (
    <tr>
      <th scope="row">{k}</th>
      <td>{children}</td>
      {n !== undefined && <td className="n">{n}</td>}
    </tr>
  )
}

/** A JSON blob out of the audit log, as one readable line. Never thrown by a
 *  row somebody wrote by hand, and never expanded into anything shaped like a
 *  document: these columns hold status and money, not PII (rule 9). */
function auditWords(raw: string | null): string {
  if (!raw) return ''
  try {
    const v = JSON.parse(raw)
    if (v === null || typeof v !== 'object') return String(v)
    return Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== null && x !== undefined && x !== '')
      .map(([k, x]) => `${k} ${typeof x === 'number' && /cents$/i.test(k) ? usd(x) : String(x)}`)
      .join(', ')
  } catch {
    return raw
  }
}

export default async function MakerDetail({
  params, searchParams,
}: {
  params: Promise<{ id: string }>
  /** `add` is a quick fill: the code of an add-on whose name and price land
   *  in the add-a-line form, ready to be pressed rather than typed. `resend`
   *  is how the invoice email reports back, and `addon` how taking an add-on
   *  off does: both are told to return here rather than to the roster. */
  searchParams: Promise<{
    add?: string; resend?: string; addon?: string; move?: string; lineup?: string
    space?: string
    /** How many spaces the outcome above was about. */
    spacen?: string
    /** What pasting a list in for a maker reported back, and how many lines. */
    inv?: string
    invn?: string
    /** What correcting the shop name reported back. */
    name?: string
    /** What sharing a payout account reported back. */
    share?: string
    /** What closing a balance that is not owed reported back. */
    settle?: string
    /** What asking Stripe about the payout account reported back. */
    checked?: string
  }>
}) {
  const { id } = await params
  const { add, resend, addon, move, lineup, space: spaceMsg, share: shareMsg,
    settle: settleMsg, checked: checkedMsg, spacen, inv: invMsg, invn,
    name: nameMsg } = await searchParams

  const [row] = await db
    .select({ booking: bookings, vendor: vendors, app: applications, space: spaceTypes })
    .from(bookings)
    .innerJoin(vendors, eq(bookings.vendorId, vendors.id))
    .innerJoin(applications, eq(bookings.applicationId, applications.id))
    .innerJoin(spaceTypes, eq(bookings.spaceTypeId, spaceTypes.id))
    .where(eq(bookings.id, id))
    .limit(1)
  if (!row) notFound()
  const { booking, vendor, app, space } = row

  /* The booking's own show, not the active one. A booking outlives a season
     and this page has to read correctly in February. */
  const show = await db.query.shows.findFirst({ where: eq(shows.id, booking.showId) })
  if (!show) notFound()

  /* The authoritative figures, from the one function that builds an invoice
     for this booking. The maker's pay page and the Stripe session are built
     from the same call, so what is printed here is what the maker is asked for. */
  const found = await boothInvoice(db, booking.id)
  if (!found) notFound()
  const { invoice } = found

  /* The same lines again, with their ids, because an invoice line has to be
     voidable and `Invoice` carries labels only. Oldest first, which is the
     order they happened in. */
  const charges = await db
    .select()
    .from(bookingCharges)
    .where(eq(bookingCharges.bookingId, booking.id))
    .orderBy(asc(bookingCharges.createdAt))
  const live = charges.filter((c) => !c.voidedAt)
  const dead = charges.filter((c) => c.voidedAt)

  /* Extras bought on the application, at the price snapshotted then. */
  const extras = await db
    .select({
      id: bookingAddons.id, name: addOns.name, priceCents: bookingAddons.priceCents,
      voidedAt: bookingAddons.voidedAt, voidedBy: bookingAddons.voidedBy,
      voidReason: bookingAddons.voidReason,
    })
    .from(bookingAddons)
    .innerJoin(addOns, eq(bookingAddons.addOnId, addOns.id))
    .where(eq(bookingAddons.bookingId, booking.id))

  /* Standing is separate from status on purpose: a confirmed booking that
     grew a second day is both paid and owing, and only this says so. */
  const ledger = ledgerFor({
    priceCents: booking.priceCents,
    addonsCents: booking.addonsCents,
    amountPaidCents: booking.amountPaidCents,
    charges: charges.map((c) => ({
      id: c.id, description: c.description, amountCents: c.amountCents, voidedAt: c.voidedAt,
    })),
  })

  /* Every write anybody has made against this booking, newest first. */
  const history = await db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.entity, 'booking'), eq(auditLog.entityId, booking.id)))
    .orderBy(desc(auditLog.at))

  /* Their item list, as the register will read it. On this page because it
     is the first thing anybody checks when a maker says "I added my prices
     and nothing happened": rows here mean the writing worked and the reading
     did not, and no rows mean the opposite. It is also simply what staff need
     to see before the show. */
  const items = await inventoryFor(db, booking.id)

  /* The last time Stripe refused this maker's payout setup, if it ever has.
     The maker is told one plain sentence, which is right, so without this the
     reason lived only in a platform log nobody reads. "It did not work" is
     not something anybody can act on; the sentence Stripe actually said is. */
  const [payoutTrouble] = await db
    .select({ at: auditLog.at, after: auditLog.after })
    .from(auditLog)
    .where(and(
      eq(auditLog.entity, 'vendor'),
      eq(auditLog.entityId, vendor.id),
      eq(auditLog.action, 'connect_failed'),
    ))
    .orderBy(desc(auditLog.at))
    .limit(1)
  /* Whose account this maker is paid through, when it is somebody else's.
     Drew, 30 October: one mother, two daughters, two booths, and she should
     fill the form in once. The breakdown stays per booking; only the bank
     account is shared. */
  const [payoutOwner] = vendor.payoutsViaVendorId
    ? await db
        .select({
          shopName: vendors.shopName,
          vendorCode: bookings.vendorCode,
          /* Her readiness IS the owner's readiness, because the account is
             the owner's. Reading her own columns would say "not started"
             for ever, under a line saying she is paid through somebody
             else: two true-looking sentences contradicting each other. */
          stripeAccountId: vendors.stripeAccountId,
          payoutsEnabled: vendors.payoutsEnabled,
          connectRequirements: vendors.connectRequirements,
          connectDisabledReason: vendors.connectDisabledReason,
          connectUpdatedAt: vendors.connectUpdatedAt,
        })
        .from(vendors)
        .leftJoin(bookings, and(
          eq(bookings.vendorId, vendors.id), eq(bookings.showId, booking.showId),
        ))
        .where(eq(vendors.id, vendor.payoutsViaVendorId))
        .limit(1)
    : []

  /* A refusal is news until Stripe says otherwise, and then it is history.
     
     Drew, 30 October, looking at his own row: "this is not true, I swear to
     god I connected it." He had. What he was reading was yesterday's
     platform-profile refusal, written to the audit log when it happened and
     printed at the top of his page ever since, because nothing asked whether
     it was still so. Stripe had reported on that account several times
     since.
     
     connect_updated_at is written every time Stripe tells us anything about
     the account, by the webhook or by a refresh. Anything Stripe has said
     after the refusal supersedes it. */
  const payoutError = (() => {
    if (!payoutTrouble?.after) return null
    const toldSince = vendor.connectUpdatedAt && payoutTrouble.at
      && new Date(vendor.connectUpdatedAt) > new Date(payoutTrouble.at)
    if (toldSince) return null
    try {
      const v = JSON.parse(payoutTrouble.after) as { during?: string; detail?: string }
      return v.detail ? { during: v.during ?? 'setting up payouts', detail: v.detail } : null
    } catch { return null }
  })()

  /* What this maker could be moved to, and what could be added to their
     invoice. Both come off the Show record rather than out of this file, so a
     price nobody typed here can never appear on an invoice (rule 6). */
  /* Every space this booking holds. Outdoors a space is a day, so this is
     how a maker who is there all three days is recorded. */
  const held = await db
    .select({
      id: bookingSpaces.id,
      label: spaceTypes.label,
      track: spaceTypes.track,
      priceCents: bookingSpaces.priceCents,
      voidedAt: bookingSpaces.voidedAt,
      voidedBy: bookingSpaces.voidedBy,
      voidReason: bookingSpaces.voidReason,
      sortOrder: spaceTypes.sortOrder,
    })
    .from(bookingSpaces)
    .innerJoin(spaceTypes, eq(bookingSpaces.spaceTypeId, spaceTypes.id))
    .where(eq(bookingSpaces.bookingId, booking.id))
    .orderBy(asc(spaceTypes.sortOrder))
  const liveSpaces = held.filter((h) => !h.voidedAt)
  const goneSpaces = held.filter((h) => h.voidedAt)

  const allSpaces = await activeSpaceTypes(show.id)
  const spaceChoices = allSpaces.filter((t) => t.track === space.track)
  /* The same track only: indoor is consignment and outdoor is a booth
     licence, so mixing them on one booking would make "what does this maker
     owe us" unanswerable. Changing track wholesale is its own control. */
  const grantable = allSpaces.filter(
    (t) => t.track === space.track && !liveSpaces.some((h) => h.label === t.label),
  )

  /* Every space except the one they are in. Not just the other track's: a
     maker who was moved to outdoor and landed on the wrong DAY has the same
     problem, and once she has paid the ordinary space control will not take
     it either. */
  const moveChoices = allSpaces.filter((t) => t.id !== booking.spaceTypeId)
  const presets = chargePresets(await activeAddOns(show.id), space.track)
  const fill = presetFill(presets, add)

  const paid = isPaid(booking.status)
  const inFlight = booking.status === 'payment_processing'
  const gone = !holdsSpace(booking.status)
  /* The fee and the footprint are frozen once money has moved or is moving.
     Editing either then only makes the record disagree with the bank. */
  const frozen = paid || inFlight
  const thumb = thumbnailFor({ thumbnailUrl: app.thumbnailUrl, photos: app.photos })
  /* Why the invoice email would refuse, worked out before it is pressed. A
     button that bounces teaches somebody not to trust the screen. */
  const cannotResend = resendProblem({
    status: booking.status,
    amountDueCents: invoice.amountDueCents,
    payToken: booking.payToken,
    email: vendor.email,
  })
  /* Both kinds of removed line read the same to a person, so they are shown
     as one list rather than as two sections that happen to mean the same
     thing. Add-on ids and charge ids are both uuids, so the keys cannot
     collide. */
  const takenOff = [
    ...dead.map((c) => ({
      id: c.id, description: c.description, amountCents: c.amountCents,
      voidedAt: c.voidedAt, voidedBy: c.voidedBy, voidReason: c.voidReason,
    })),
    ...extras.filter((e) => e.voidedAt).map((e) => ({
      id: e.id, description: e.name, amountCents: e.priceCents,
      voidedAt: e.voidedAt, voidedBy: e.voidedBy, voidReason: e.voidReason,
    })),
  ]
  const resendSaid = resendNotice(resend ?? '')
  const addonSaid = addonNotice(addon ?? '')
  const moveSaid = moveNotice(move ?? '')
  const lineupSaid = lineupNotice(lineup ?? '')
  const spaceSaid = spaceNotice(spaceMsg ?? '', Number(spacen) || 1)
  const settleSaid = settleNotice(settleMsg ?? '')
  const checkSaid = checkNotice(checkedMsg ?? '')
  const invSaid = invNotice(invMsg ?? '', Number(invn) || 0)
  const nameSaid = nameNotice(nameMsg ?? '')
  /* Whether this maker has a Getting paid section at all. Named rather than
     inlined because what sharing a payout account reported back belongs in
     that section, beside the control that was pressed, and has to fall back
     to the top of the page when there is no section to put it in. */
  const payoutsShown = owesPayoutSetup(space.track)
    && show?.payoutSetup === 'on' && paymentsConfigured()
  const offLineup = Boolean(booking.lineupHiddenAt)
  const permit = permitState({
    /* The booked space, not the application: an outdoor maker owes a permit
       and an indoor consignment one does not, and Sunsea applied indoor. */
    track: space.track, permitStatus: app.permitStatus,
    sellerPermit: app.sellerPermit, occasionalSeller: app.occasionalSeller,
  })

  return (
    <>
      {/* Scoped to this page. The preset strip is the one shape the admin does
          not already have, and globals.css is not mine to edit. */}
      <style>{`
        .adm-spaces { border: 0; padding: 0; margin-bottom: 20px; }
        .adm-spaces > legend { padding: 0; margin-bottom: 7px; }
        .adm-spaces .adm-check { margin-bottom: 6px; }
        .mk-quick { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0 18px; }
        .mk-quick a { text-decoration: none; }
        .mk-quick a[aria-current="true"] {
          background: var(--ad-ink); border-color: var(--ad-ink); color: #fff;
        }
        .mk-add { border: 1px solid var(--ad-line-2); border-radius: 2px;
          padding: 16px 18px 18px; background: var(--ad-card); }
        .mk-add .mk-fields { display: grid; gap: 12px 16px;
          grid-template-columns: minmax(0, 2fr) 110px minmax(0, 2fr); align-items: end; }
        .mk-add .adm-field { margin-bottom: 0; }
        .mk-total { display: flex; gap: 10px; align-items: baseline;
          justify-content: space-between; padding: 12px 0;
          border-bottom: 1px solid var(--ad-line); }
        .mk-total:last-child { border-bottom: 0; }
        .mk-total.due { border-top: 1px solid var(--ad-line-2); border-bottom: 0; }
        .mk-id { display: flex; gap: 16px; align-items: flex-start; }
        .mk-id img { width: 88px; height: 88px; object-fit: cover; border-radius: 2px;
          border: 1px solid var(--ad-line); background: var(--ad-sunk); }
        /* The who and why under a voided line, across both columns rather
           than squeezed under the description. */
        .adm-lines li > .adm-sub2 { grid-column: 1 / -1; }
        @media (max-width: 720px) {
          .mk-add .mk-fields { grid-template-columns: minmax(0, 1fr); }
        }
      `}</style>

      <nav className="adm-queue" aria-label="Back to the roster">
        <Link href="/admin/roster" className="adm-lk">
          <span aria-hidden="true">←</span> Roster
        </Link>
        <span className="pos">{booking.vendorCode}</span>
      </nav>

      {payoutError && (
        <p className="adm-note" role="status">
          <strong>Stripe refused their payout setup</strong> while {payoutError.during}.
          It said: {payoutError.detail}
        </p>
      )}
      {/* Only as a fallback. Normally this prints inside Getting paid, beside
          the control that was pressed; up here it is a long way from it, and
          a refusal nobody reads is a write nobody knows did not happen. */}
      {shareMsg && !payoutsShown && <p className="adm-note" role="status">{shareMsg}</p>}
      {resendSaid && <p className="adm-note" role="status">{resendSaid}</p>}
      {addonSaid && <p className="adm-note" role="status">{addonSaid}</p>}
      {moveSaid && <p className="adm-note" role="status">{moveSaid}</p>}
      {lineupSaid && <p className="adm-note" role="status">{lineupSaid}</p>}
      {spaceSaid && <p className="adm-note" role="status">{spaceSaid}</p>}

      <PageHead
        title={vendor.shopName}
        sub={`${booking.vendorCode} · ${space.label} · ${show.name} · ${fmtRange(show.startsOn, show.endsOn)}`}
      >
        <span className="adm-tags">
          <span className="adm-tag">{space.track === 'indoor' ? 'Indoor' : 'Outdoor'}</span>
          <span className="adm-tag" data-warn={paid || inFlight || gone ? undefined : '1'}>
            {gone ? 'Released' : paid ? 'Paid' : inFlight ? 'Clearing' : 'Not paid'}
          </span>
          <span className="adm-tag" data-warn={ledger.balanceCents > 0 ? '1' : undefined}>
            {standingWords(ledger)}
          </span>
        </span>
      </PageHead>

      <div className="adm-review">
        <div>
          {/* ── who they are ── */}
          <div className="adm-sec" style={{ marginTop: 0 }}>
            <h2>The maker</h2>
            <Link className="adm-lk" href={`/admin/applications/${app.id}`}>
              Their application <span aria-hidden="true">→</span>
            </Link>
          </div>
          {nameSaid && <p className="adm-note" role="status">{nameSaid}</p>}

          {/* Chelsy, 3 November: "you have both booths listed as Little Yoked
              Creations. Mine for my potpourri is just Yoked Creations." Two
              booths, two addresses, and the row behind one of them carried
              the other's name. Nothing in here could change it. */}
          <details className="adm-fold" style={{ maxWidth: 760, marginTop: 0 }}>
            <summary>Correct the shop name</summary>
            <p className="adm-note">
              This is what the public lineup shows, what every email from here
              on says, and what goes on their statement. It belongs to the
              maker rather than to this booth, so a maker holding two booths
              under one address would see it on both.
            </p>
            <form action={renameShop}>
              <input type="hidden" name="bookingId" value={booking.id} />
              <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
              <label className="adm-field" htmlFor="shopname">
                <span className="lb">Shop name</span>
                <input className="inp" id="shopname" name="shopName" type="text"
                  defaultValue={vendor.shopName} maxLength={MAX_SHOP}
                  autoComplete="off" required />
              </label>
              <SubmitButton className="adm-btn">Save the name</SubmitButton>
            </form>
          </details>

          <div className="mk-id">
            {thumb.url
              /* eslint-disable-next-line @next/next/no-img-element */
              ? <img src={thumb.url} alt={`${vendor.shopName}, from their application`} />
              : <span className="adm-thumb-none" aria-hidden="true">no photo</span>}
            <table className="adm-fx">
              <tbody>
                <Row k="Contact" n={booking.vendorCode}>
                  {vendor.contactName}
                  <span className="adm-sub2">
                    <a className="adm-a" href={`mailto:${vendor.email}`}>{vendor.email}</a>
                    {vendor.phone ? ` · ${vendor.phone}` : ''}
                  </span>
                </Row>
                <Row k="Space" n={usd(booking.priceCents)}>
                  {space.label}
                  <span className="adm-sub2">
                    {space.dimensions ? `${space.dimensions} · ` : ''}
                    {space.track === 'outdoor'
                      ? 'Outdoor booth, no commission'
                      : `Indoor consignment, ${bpsLabel(booking.commissionBps)} commission`}
                  </span>
                </Row>
                <Row k="Show">
                  {show.name}
                  <span className="adm-sub2">{show.venueName}</span>
                </Row>
                <Row k="Paperwork" n={permit === 'on_file' || permit === 'occasional_documented'
                  ? 'On file' : space.track === 'indoor' ? 'Not needed' : ''}>
                  {space.track === 'indoor'
                    ? 'Sells inside, so no permit is needed: Mermade is the retailer of record.'
                    : permit === 'on_file'
                      ? 'Seller’s permit number on file.'
                      : permit === 'occasional_documented'
                        ? 'CDTFA-410-D on file.'
                        : 'No permit number and no 410-D yet. This blocks load-in.'}
                </Row>
              </tbody>
            </table>
          </div>

          {/* ── the invoice ── */}
          <div className="adm-sec">
            <h2>Invoice</h2>
            <span className="c">{invoice.lines.length} {invoice.lines.length === 1 ? 'line' : 'lines'}</span>
          </div>
          <table className="adm-fx">
            <caption className="adm-sr">
              What {vendor.shopName} owes for {show.name}, line by line.
            </caption>
            <tbody>
              <Row k="Space" n={usd(booking.priceCents)}>{space.label}</Row>
              {/* The further spaces that cost extra. They are in the total, so
                  they have to be in the rows: an invoice whose lines do not add
                  up to what the button charges is us being wrong in front of a
                  maker. A space granted at no charge is not a line, because it
                  is not money. */}
              {liveSpaces.filter((h) => h.priceCents !== null && h.label !== space.label)
                .map((h) => (
                  <Row key={h.id} k="Space" n={usd(h.priceCents!)}>{h.label}</Row>
                ))}
              {extras.filter((e) => !e.voidedAt).map((e) => (
                <Row key={e.id} k="Add-on" n={usd(e.priceCents)}>
                  {e.name}
                  {/* The control Hillary went looking for and did not find.
                      An add-on is the line staff most often need to remove
                      and it was the one line with nothing on it. */}
                  <details className="adm-mask" style={{ marginTop: 8 }}>
                    <summary>
                      <span className="mk">Take off</span>
                      <span className="adm-sr"> {e.name}</span>
                    </summary>
                    <form action={voidBoothAddon}>
                      <input type="hidden" name="addonId" value={e.id} />
                      <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                      <label className="adm-sr" htmlFor={`va-${e.id}`}>
                        Why this add-on comes off
                      </label>
                      <input className="inp" id={`va-${e.id}`} name="reason" type="text"
                        placeholder="Why (goes in the audit log)" />
                      <SubmitButton className="adm-btn-q">Take it off</SubmitButton>
                    </form>
                  </details>
                </Row>
              ))}
              {live.map((c) => (
                <Row key={c.id} k="Line" n={usd(c.amountCents)}>
                  {c.description}
                  <span className="adm-sub2">
                    Added {fmtDateTime(c.createdAt)} by {c.createdBy}
                    {c.reason ? ` · ${c.reason}` : ''}
                  </span>
                  <details className="adm-mask" style={{ marginTop: 8 }}>
                    <summary>
                      <span className="mk">Take off</span>
                      <span className="adm-sr"> {c.description}</span>
                    </summary>
                    <form action={voidBoothCharge}>
                      <input type="hidden" name="chargeId" value={c.id} />
                      <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                      <label className="adm-sr" htmlFor={`vr-${c.id}`}>
                        Why this line comes off
                      </label>
                      <input className="inp" id={`vr-${c.id}`} name="reason" type="text"
                        placeholder="Why (goes in the audit log)" />
                      <SubmitButton className="adm-btn-q">Take it off</SubmitButton>
                    </form>
                  </details>
                </Row>
              ))}
            </tbody>
          </table>

          <div style={{ maxWidth: 760, marginTop: 18 }}>
            <p className="mk-total">
              <span>Invoice total</span>
              <span className="adm-money">{usd(invoice.totalCents)}</span>
            </p>
            <p className="mk-total">
              <span>Paid{booking.paidVia ? ` by ${viaLabel(booking.paidVia).toLowerCase()}` : ''}</span>
              <span className="adm-money">{usd(invoice.paidCents)}</span>
            </p>
            <p className="mk-total due">
              <span><strong>Still to pay</strong></span>
              <span className="adm-money"><strong>{usd(invoice.amountDueCents)}</strong></span>
            </p>
            {/* A confirmed booking that still reads as owing. Usually real
                debt: she added a day and has not paid for it, and the invoice
                is right to ask. Sometimes not: the fee was corrected after
                she paid, or her space was put on the booking once the money
                had already been matched by hand. Until this control there was
                no way to say the second thing, because markPaid refuses a
                booking that is already confirmed, so the only way off a page
                reading "There is more to pay" was taking money nobody owed. */}
            {isPaid(booking.status) && invoice.amountDueCents > 0 && (
              <details className="adm-fold" style={{ marginTop: 12 }}>
                <summary>Nothing more is owed</summary>
                <p className="adm-note">
                  They have paid {usd(invoice.paidCents)} against an invoice that
                  now totals {usd(invoice.totalCents)}, so their page is asking for
                  the {usd(invoice.amountDueCents)} difference. Use this only if that
                  difference is not theirs to pay. It records what arrived as the
                  full invoice and takes the ask off their page. It moves no money
                  and refunds nothing.
                </p>
                <form action={settleBoothBalance}>
                  <input type="hidden" name="bookingId" value={booking.id} />
                  <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                  <label className="adm-field">
                    <span className="lb">Why is it not owed?</span>
                    <input className="inp" name="reason" type="text" required
                      maxLength={NOTE_MAX} autoComplete="off"
                      placeholder="Fee corrected after she paid" />
                  </label>
                  <SubmitButton className="btn btn--primary">
                    Mark nothing more owed
                  </SubmitButton>
                </form>
              </details>
            )}
            {settleSaid && <p className="adm-note">{settleSaid}</p>}
            {standing(ledger) === 'overpaid' && (
              <p className="adm-note">
                {usd(-ledger.balanceCents)} more has arrived than this invoice now asks for.
                Refund it or carry it as a credit: nothing here moves money either way.
              </p>
            )}
          </div>

          {/* ── the headline control ──
              Open, not folded away. This is the thing the roster made hard:
              a second day, a corner, priority placement, a credit. It works
              whether or not they have paid, which is the case it exists for. */}
          <div className="adm-sec" id="add">
            <h2>Add a line</h2>
            <span className="c">lands on the invoice at once</span>
          </div>
          {gone && (
            <p className="adm-note tight">
              This booking no longer holds a space, so nothing more will be collected against
              it. A line added here is a record, not a bill.
            </p>
          )}
          {presets.length > 0 && (
            <>
              <p className="adm-note tight">
                Press one to fill the form below, then Add line. Prices come from the show
                settings, so they are whatever {show.name} is charging.
              </p>
              <div className="mk-quick">
                {presets.map((p) => (
                  <a
                    key={p.code} className="adm-btn-q"
                    href={`/admin/roster/${booking.id}?add=${encodeURIComponent(p.code)}#add`}
                    aria-current={add === p.code ? 'true' : undefined}
                  >
                    {p.label} {usd(p.amountCents)}
                  </a>
                ))}
              </div>
            </>
          )}
          <form action={addBoothCharge} className="mk-add">
            <input type="hidden" name="bookingId" value={booking.id} />
            <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
            <div className="mk-fields">
              <label className="adm-field" htmlFor="cd">
                <span className="lb">What it is for</span>
                <input className="inp" id="cd" name="description" type="text" required
                  defaultValue={fill.description} autoComplete="off"
                  placeholder="Sunday booth, corner, priority" />
              </label>
              <label className="adm-field" htmlFor="ca">
                <span className="lb">Dollars</span>
                <input className="inp" id="ca" name="dollars" type="text" required
                  inputMode="decimal" defaultValue={fill.dollars} autoComplete="off"
                  placeholder="450.00" />
              </label>
              <label className="adm-field" htmlFor="cr">
                <span className="lb">Why</span>
                <input className="inp" id="cr" name="reason" type="text" autoComplete="off"
                  placeholder="Goes in the audit log" />
              </label>
            </div>
            <SubmitButton className="adm-btn" style={{ marginTop: 16 }}>
              Add line
              <span className="adm-sr"> to {vendor.shopName}&rsquo;s invoice</span>
            </SubmitButton>
            <p className="adm-note" style={{ marginTop: 12 }}>
              A minus sign takes money off: type -40.00 for a credit. The pay link then asks
              for the balance and never the whole fee again. Any half-finished Stripe checkout
              of theirs is cancelled, so the old figure cannot be paid by mistake.
            </p>
          </form>

          {/* ── what was taken off ──
              Quieter, and never gone. Rule 3: voided, not deleted, with who
              and why, so this invoice can be read back in December. */}
          {takenOff.length > 0 && (
            <>
              <div className="adm-sec">
                <h2>Taken off</h2>
                <span className="c">{takenOff.length} voided</span>
              </div>
              <ul className="adm-lines" style={{ maxWidth: 760 }}>
                {takenOff.map((c) => (
                  <li key={c.id} className="off">
                    <span>{c.description}</span>
                    <span className="adm-money">{usd(c.amountCents)}</span>
                    <span className="adm-sub2">
                      Taken off {c.voidedAt ? fmtDateTime(c.voidedAt) : ''}
                      {c.voidedBy ? ` by ${c.voidedBy}` : ''}
                      {c.voidReason ? ` · ${c.voidReason}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="adm-note">
                These do not count towards the total. They stay here so the invoice adds up
                the same way in December as it does today.
              </p>
            </>
          )}

          {/* ── every write against this booking ── */}
          <div className="adm-sec">
            <h2>History</h2>
            <span className="c">
              {history.length} {history.length === 1 ? 'entry' : 'entries'}
            </span>
          </div>
          {history.length === 0 ? (
            <p className="adm-empty">Nothing has changed on this booking yet.</p>
          ) : (
            <ol className="adm-time">
              {history.map((h) => (
                <li key={h.id} className="adm-time__row">
                  <div className="adm-time__when mono">{fmtDateTime(h.at)}</div>
                  <div>
                    <div className="adm-time__title">{h.action.replace(/_/g, ' ')}</div>
                    <div className="adm-sub2">by {h.actor}{h.reason ? ` · ${h.reason}` : ''}</div>
                    {(auditWords(h.before) || auditWords(h.after)) && (
                      <div className="adm-sub2">
                        {auditWords(h.before) && <>was {auditWords(h.before)}. </>}
                        {auditWords(h.after) && <>now {auditWords(h.after)}.</>}
                      </div>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          )}

          {/* ── what they have at this show ──
              Drew, 26 Sept: "treat each and every one of our days and inside
              spaces as like an a la carte product, so I have full control
              over what this person has access to this show regardless of
              whatever fees they paid."

              So access and invoicing are two decisions here. A space added
              with no price changes what she has and not what she owes, which
              is what an outdoor maker who is there all three days needs. A
              space with a price lands on her invoice as its own line and she
              can be re-invoiced from this page. */}
          {/* Indoor only: Mermade rings those sales, so Mermade needs the
              prices. An outdoor maker runs her own register. */}
          {space.track !== 'outdoor' && (
            <>
              <div className="adm-sec" style={{ marginTop: 26 }}>
                <h2>Their inventory</h2>
                <span className="c">
                  {items.length === 0
                    ? 'nothing yet'
                    : booking.inventorySubmittedAt
                      ? `${items.length} ${items.length === 1 ? 'line' : 'lines'} · sent ${fmtDateTime(booking.inventorySubmittedAt)}`
                      : `${items.length} ${items.length === 1 ? 'line' : 'lines'} · not sent yet`}
                </span>
              </div>
              {items.length === 0 ? (
                <p className="adm-note">
                  They have not put any prices in yet. The list opens on their
                  account page once the show has an item list date.
                </p>
              ) : (
                <pre className="adm-pre" style={{ maxWidth: 760 }}>
                  {items.map((i) => formatLine({
                    label: i.label, priceCents: i.priceCents,
                    breaks: i.breaks,
                  })).join('\n')}
                </pre>
              )}

              {invSaid && <p className="adm-note" role="status">{invSaid}</p>}

              {/* For a list that arrived another way. Two makers in four days
                  emailed theirs rather than typing them in, and the answer
                  until now was to tell them to go and do it themselves. */}
              <details className="adm-fold" style={{ maxWidth: 760 }}>
                <summary>Paste a list in for them</summary>
                <p className="adm-note">
                  For prices they sent by email or text. Same box as the one on
                  their own page, so one line per price and a name only if you
                  want one. It adds to what they already have rather than
                  replacing it, and the history records that you typed it.
                </p>
                <form action={pasteInventoryForMaker}>
                  <input type="hidden" name="bookingId" value={booking.id} />
                  <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                  <label className="adm-field" htmlFor="invpaste">
                    <span className="lb">Their list</span>
                    <textarea className="inp" id="invpaste" name="list" rows={8}
                      placeholder={'Belt $45\nKeychain $20, 2 for $35\n$12.50'} />
                  </label>
                  <p className="adm-note">
                    <label>
                      <input type="checkbox" name="markFiled" value="1" defaultChecked />
                      {' '}Mark their list as sent
                    </label>
                    <span className="adm-sub2">
                      Leave this on for a whole list somebody emailed in: they
                      sent it, you only did the typing, and it stops them being
                      chased for a list you are holding. Turn it off if more is
                      still coming.
                    </span>
                  </p>
                  <SubmitButton className="adm-btn">Add these lines</SubmitButton>
                </form>
              </details>
            </>
          )}

          {/* Where this maker stands on getting PAID.
              
              Drew, 30 October, having just finished his own Connect
              onboarding and watched the roster list say "Payouts ready":
              "I'm not seeing this reflected when I click into the profile."
              He was not. The list carried a chip and the page it opens
              carried nothing at all, except a refusal if there had ever been
              one, which is the worst half of the story on its own.
              
              Read from our own columns, which only the webhook and an
              explicit refresh write: payouts_enabled is Stripe's verdict and
              nothing here stands in for it. Outdoor makers are never asked,
              because they take their own money. */}
          {payoutsShown && (() => {
            /* The account that actually pays this maker: theirs, or the one
               they are paid through. */
            const acct = payoutOwner ?? vendor
            const state = connectState({
              stripeAccountId: acct.stripeAccountId,
              payoutsEnabled: acct.payoutsEnabled,
              connectRequirements: acct.connectRequirements,
              connectDisabledReason: acct.connectDisabledReason,
            })
            const says: Record<string, string> = {
              ready: 'Ready. Their share reaches them automatically after the show.',
              in_review: 'Stripe is checking what they sent. Nothing for anybody to do.',
              unfinished: 'They started and Stripe wants more before it will pay them.',
              disabled: 'Stripe has put payouts on hold for this account.',
              not_started: 'They have not started. Nothing can be paid out to them yet.',
            }
            const wants = requirementsInPlainWords(requirementList(acct.connectRequirements))
            return (
              <>
                <div className="adm-sec" id="paid" style={{ marginTop: 26 }}>
                  <h2>Getting paid</h2>
                  <span className="c">{state.replace(/_/g, ' ')}</span>
                </div>
                {shareMsg && <p className="adm-note" role="status">{shareMsg}</p>}
                {checkSaid && <p className="adm-note" role="status">{checkSaid}</p>}
                <p className="adm-note" role="status">{says[state]}</p>
                {wants.length > 0 && (
                  <>
                    <p className="adm-sub2">Stripe is still waiting on:</p>
                    <ul className="adm-probs">
                      {wants.map((w) => <li key={w}>{w}</li>)}
                    </ul>
                  </>
                )}
                {acct.connectDisabledReason && (
                  <p className="adm-sub2">Stripe gave the reason: {acct.connectDisabledReason}</p>
                )}
                <p className="adm-sub2">
                  {acct.connectUpdatedAt
                    ? `Stripe last told us on ${fmtDateTime(acct.connectUpdatedAt)}.`
                    : 'Stripe has never reported on this account.'}
                </p>

                {/* Because everything above is whatever the last webhook left
                    behind, and for the one maker who is stuck that is a
                    snapshot of the moment she got stuck. The person helping
                    her needs today's answer and the requirement list that
                    comes with it. */}
                <form action={checkPayoutAccount}>
                  <input type="hidden" name="bookingId" value={booking.id} />
                  <SubmitButton className="btn btn--quiet">
                    Check with Stripe now
                  </SubmitButton>
                </form>

                {/* One account, two booths. The statements stay separate,
                    because a statement is per booking; only where the money
                    lands is shared. Said plainly here so that a maker with
                    no Stripe setup and a payout anyway is never a mystery in
                    December. */}
                {payoutOwner ? (
                  <>
                    <p className="adm-note" role="status">
                      <strong>{sharedWords(payoutOwner)}</strong> The state above is
                      that account&rsquo;s. This maker has none of her own and is not
                      asked for one; her statements stay separate.
                    </p>
                    <details className="adm-fold">
                      <summary>Put them back on their own account</summary>
                      <form action={unsharePayoutAccount} className="adm-form">
                        <input type="hidden" name="bookingId" value={booking.id} />
                        <label className="adm-field">
                          <span className="lb">Why</span>
                          <input className="inp" name="reason" required minLength={3}
                            maxLength={200} placeholder="Why?" />
                        </label>
                        <p className="adm-sub2">
                          They will have no payout account again and will be asked
                          to set one up. {payoutOwner.shopName}&rsquo;s account is
                          untouched.
                        </p>
                        <SubmitButton className="btn btn--quiet">
                          Back to their own account
                        </SubmitButton>
                      </form>
                    </details>
                  </>
                ) : (
                  <details className="adm-fold">
                    <summary>Pay them through another maker&rsquo;s account</summary>
                    <form action={sharePayoutAccount} className="adm-form">
                      <input type="hidden" name="bookingId" value={booking.id} />
                      <p className="adm-sub2">
                        For a maker whose money belongs with somebody else&rsquo;s:
                        two booths run by one household, or a parent holding the
                        account for a child&rsquo;s table. They are paid into that
                        maker&rsquo;s account and never asked to set one up. The
                        statements stay separate, so each booth keeps its own
                        sales and its own commission.
                      </p>
                      <label className="adm-field">
                        <span className="lb">Whose account</span>
                        <input className="inp" name="code" required maxLength={10}
                          placeholder="MM18" />
                      </label>
                      <label className="adm-field">
                        <span className="lb">Why</span>
                        <input className="inp" name="reason" required minLength={3}
                          maxLength={200} placeholder="Why?" />
                      </label>
                      <SubmitButton className="btn btn--quiet">
                        Pay through that account
                      </SubmitButton>
                    </form>
                  </details>
                )}
              </>
            )
          })()}

          <div className="adm-sec" style={{ marginTop: 26 }}>
            <h2>What they have at this show</h2>
            <span className="c">{liveSpaces.length} {liveSpaces.length === 1 ? 'space' : 'spaces'}</span>
          </div>

          <ul className="adm-lines mk-spaces" style={{ maxWidth: 760 }}>
            {liveSpaces.map((h) => (
              <li key={h.id}>
                <span>{h.label}</span>
                <span className="adm-money">
                  {h.priceCents === null ? 'in the booth fee' : usd(h.priceCents)}
                </span>
                {liveSpaces.length > 1 && (
                  <span className="adm-sub2">
                    <details className="adm-mask">
                      <summary>
                        <span className="mk">Take off</span>
                        <span className="adm-sr"> {h.label}</span>
                      </summary>
                      <form action={revokeBoothSpace}>
                        <input type="hidden" name="spaceId" value={h.id} />
                        <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                        <label className="adm-sr" htmlFor={`rs-${h.id}`}>Why it comes off</label>
                        <input className="inp" id={`rs-${h.id}`} name="reason" type="text"
                          placeholder="Why (goes in the audit log)" />
                        <SubmitButton className="adm-btn-q">Take it off</SubmitButton>
                      </form>
                    </details>
                  </span>
                )}
              </li>
            ))}
          </ul>

          {goneSpaces.length > 0 && (
            <ul className="adm-lines" style={{ maxWidth: 760 }}>
              {goneSpaces.map((h) => (
                <li key={h.id} className="off">
                  <span>{h.label}</span>
                  <span className="adm-money">
                    {h.priceCents === null ? 'in the booth fee' : usd(h.priceCents)}
                  </span>
                  <span className="adm-sub2">
                    Taken off {h.voidedAt ? fmtDateTime(h.voidedAt) : ''}
                    {h.voidedBy ? ` by ${h.voidedBy}` : ''}
                    {h.voidReason ? ` · ${h.voidReason}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {!gone && grantable.length > 0 && (
            <div className="mk-card" style={{ maxWidth: 760 }}>
              <form action={grantBoothSpace} className="mk-add">
                <input type="hidden" name="bookingId" value={booking.id} />
                <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                <fieldset className="adm-field adm-spaces">
                  <legend className="lb">
                    Add {space.track === 'outdoor' ? 'days' : 'spaces'}
                  </legend>
                  {grantable.map((t) => (
                    <label className="adm-check" key={t.id}>
                      <input type="checkbox" name="spaceTypeIds" value={t.id} />
                      <span>{t.label} (lists at {usd(t.priceCents)})</span>
                    </label>
                  ))}
                </fieldset>
                <label className="adm-field" htmlFor="gd">
                  <span className="lb">Charge them</span>
                  <input className="inp" id="gd" name="dollars" type="text" inputMode="decimal"
                    autoComplete="off" placeholder="Leave empty for no charge" />
                  <span className="hint">
                    Per {space.track === 'outdoor' ? 'day' : 'space'}, not for the lot.
                    Tick three and type 50 and that is three lines of $50.
                  </span>
                </label>
                <label className="adm-field" htmlFor="gr">
                  <span className="lb">Why</span>
                  <input className="inp" id="gr" name="reason" type="text" autoComplete="off"
                    placeholder="Goes in the audit log" />
                </label>
                <SubmitButton className="adm-btn">Add it</SubmitButton>
              </form>
              <p className="adm-note" style={{ marginTop: 10 }}>
                Leave the price empty to give them the {space.track === 'outdoor' ? 'day' : 'space'}
                {' '}without changing what they owe. Type an amount and it goes on their invoice as
                its own line, and you can send the invoice again below.
              </p>
            </div>
          )}

          {/* ── everything you can change about this maker ──
              Drew, 26 Sept: "the editing is happening in the sidebar. I
              should have more control kind of on the left-hand side, the
              main section." He is right. The rail is for reading what is
              true; this column is for changing it. */}
          {/* Money Stripe never sees. A card or a transfer is confirmed by a
              verified webhook and never by a person (rule 5). */}
          {!paid && !inFlight && !gone && (
            <>
              <div className="adm-sec" style={{ margin: '24px 0 10px', border: 0, paddingBottom: 0 }}>
                <h2>Mark paid</h2>
              </div>
              <form action={markPaid} className="adm-paid">
                <input type="hidden" name="bookingId" value={booking.id} />
                <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                <label className="adm-sr" htmlFor="via">How {vendor.shopName} paid</label>
                <select className="inp" id="via" name="via"
                  defaultValue={booking.saidSentVia ?? ''} required>
                  <option value="">Paid how?</option>
                  <option value="venmo">Venmo</option>
                  <option value="zelle">Zelle</option>
                  <option value="other">Cash, check, other</option>
                </select>
                <SubmitButton className="adm-btn-q">
                  Mark paid
                  <span className="adm-sr"> for {vendor.shopName}</span>
                </SubmitButton>
              </form>
              <p className="adm-note" style={{ marginTop: 10 }}>
                For a Venmo, a Zelle or a check. Cards and bank transfers confirm themselves.
              </p>
            </>
          )}

          {/* The link, and the invoice email that carries the balance. */}
          <div className="adm-sec" style={{ margin: '24px 0 10px', border: 0, paddingBottom: 0 }}>
            <h2>Send it to them</h2>
          </div>
          {booking.payToken ? (
            <>
              <PayLink
                url={`${siteUrl()}/pay/${booking.payToken}`}
                sent={Boolean(booking.linkSentAt)}
              />
              <form action={markLinkSent} style={{ marginTop: 10 }}>
                <input type="hidden" name="bookingId" value={booking.id} />
                <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                {booking.linkSentAt && <input type="hidden" name="undo" value="1" />}
                <SubmitButton className="adm-btn-q">
                  {booking.linkSentAt ? 'Sent, undo' : 'Mark sent'}
                  <span className="adm-sr"> for {vendor.shopName}</span>
                </SubmitButton>
              </form>
            </>
          ) : (
            <p className="adm-note">
              No pay link on this booking. This maker signs in at the maker portal and the
              invoice is there.
            </p>
          )}
          {/* The other half of what Drew asked for: bill somebody again after
              they have paid. It carries the balance as it stands right now, so
              a maker who paid for Saturday and added Sunday is asked for
              Sunday. Not offered on a released booking, which is nobody to
              bill. */}
          {!gone && (
            <>
              <form action={resendBoothInvoice} style={{ marginTop: 12 }}>
                <input type="hidden" name="bookingId" value={booking.id} />
                {/* This action takes a return path, so pressing it lands back
                    on this maker rather than in the roster table. */}
                <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                <label className="adm-field" htmlFor="note">
                  <span className="lb">A line at the top, if it needs one</span>
                  <input className="inp" id="note" name="note" type="text"
                    maxLength={NOTE_MAX} autoComplete="off"
                    placeholder="Sunday added, as we discussed" />
                  <span className="hint">
                    The maker reads this as What changed. Leave it empty and the email is
                    the invoice alone.
                  </span>
                </label>
                <SubmitButton className="adm-btn">
                  Email the invoice
                  <span className="adm-sr"> to {vendor.shopName}</span>
                </SubmitButton>
              </form>
              <p className="adm-note" style={{ marginTop: 10 }}>
                {cannotResend === 'settled'
                  ? 'Nothing is owed today, so this will not send. Add a line above first, '
                    + 'then email it.'
                  : cannotResend === 'nolink'
                    ? 'This booking has no pay link, so an invoice would name no way to pay.'
                    : cannotResend === 'released'
                      ? 'A bank transfer is already on its way, so asking again is how '
                        + 'somebody pays twice.'
                      : `Sends the booth-fee invoice again with the balance as it stands, ${usd(invoice.amountDueCents)} today. This is how you bill a maker who paid once and has since added something.`}
              </p>
            </>
          )}

          {/* Both frozen once money has moved. */}
          {!frozen && !gone && (
            <>
              <div className="adm-sec" style={{ margin: '24px 0 10px', border: 0, paddingBottom: 0 }}>
                <h2>Change the fee</h2>
              </div>
              <p className="adm-note tight">
                This is the space alone. The maker sees {usd(invoice.totalCents)}, because
                add-ons and lines sit on top of it.
              </p>
              <form action={setBoothPrice}>
                <input type="hidden" name="bookingId" value={booking.id} />
                <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                <label className="adm-field" htmlFor="price">
                  <span className="lb">Space fee in dollars</span>
                  <input className="inp" id="price" name="dollars" type="text" inputMode="decimal"
                    defaultValue={dollarsField(booking.priceCents)} autoComplete="off" />
                </label>
                <label className="adm-field" htmlFor="pr">
                  <span className="lb">Why</span>
                  <input className="inp" id="pr" name="reason" type="text" autoComplete="off"
                    placeholder="Goes in the audit log" />
                </label>
                <SubmitButton className="adm-btn-q">Save fee</SubmitButton>
                {booking.priceVersion > 1 && (
                  <span className="adm-sub2">Changed {booking.priceVersion - 1} times.</span>
                )}
              </form>

              {spaceChoices.length > 1 && (
                <>
                  <div className="adm-sec" style={{ margin: '24px 0 10px', border: 0, paddingBottom: 0 }}>
                    <h2>Change the space</h2>
                  </div>
                  <form action={setBoothSpace}>
                    <input type="hidden" name="bookingId" value={booking.id} />
                    <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                    <label className="adm-field" htmlFor="spaceTypeId">
                      <span className="lb">New space</span>
                      <select className="inp" id="spaceTypeId" name="spaceTypeId"
                        defaultValue={booking.spaceTypeId}>
                        {spaceChoices.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.label} (lists at {usd(t.priceCents)})
                          </option>
                        ))}
                      </select>
                      <span className="hint">
                        The fee stays {usd(booking.priceCents)} until you change it too.
                      </span>
                    </label>
                    <label className="adm-field" htmlFor="sr">
                      <span className="lb">Why</span>
                      <input className="inp" id="sr" name="reason" type="text" autoComplete="off"
                        placeholder="Goes in the audit log" />
                    </label>
                    <SubmitButton className="adm-btn-q">Save space</SubmitButton>
                  </form>
                </>
              )}
            </>
          )}

          {frozen && !gone && (
            <p className="adm-note" style={{ marginTop: 24 }}>
              The fee and the space are fixed now that money has moved. Add a line instead: it
              keeps the original fee and the change both legible. A fee that is genuinely
              wrong needs a refund and a person, not an edit.
            </p>
          )}

          {/* ── the other track ──
              Outside the frozen guard on purpose. Hillary, 25 Sept: "can you
              change an inside maker to outdoor for me? Sunsea candles, she's
              already paid." Being paid is exactly when this comes up, and
              nothing here moves money: the fee is a snapshot on the booking,
              not the space's list price, so the balance is the same after. */}
          {!gone && moveChoices.length > 0 && (
            <>
              <div className="adm-sec" style={{ margin: '24px 0 10px', border: 0, paddingBottom: 0 }}>
                <h2>Put them somewhere else</h2>
              </div>
              <form action={moveBoothTrack}>
                <input type="hidden" name="bookingId" value={booking.id} />
                <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                <label className="adm-field" htmlFor="moveTo">
                  <span className="lb">Their new space</span>
                  <select className="inp" id="moveTo" name="spaceTypeId" defaultValue="">
                    {/* No default, so a day is chosen rather than inherited from
                        whatever happens to sort first. Sunsea went to Friday
                        that way. */}
                    <option value="" disabled>Pick their space</option>
                    {moveChoices.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label} ({t.track}, lists at {usd(t.priceCents)})
                      </option>
                    ))}
                  </select>
                  <span className="hint">
                    For a maker filed on the wrong track or the wrong day, including one who
                    has already paid. The fee stays {usd(booking.priceCents)} and nothing is
                    owed or refunded. Their day on the public lineup, whether they owe us a
                    seller's permit, and whether we take a commission all follow the new space.
                  </span>
                </label>
                <label className="adm-field" htmlFor="mr">
                  <span className="lb">Why</span>
                  <input className="inp" id="mr" name="reason" type="text" autoComplete="off"
                    placeholder="Goes in the audit log" />
                </label>
                <SubmitButton className="adm-btn-q">Move them</SubmitButton>
              </form>
            </>
          )}

          {/* ── the public lineup ──
              Not the danger control below it, and deliberately nowhere near
              it: this changes what a shopper sees and nothing else. The
              booking, the space and the pay link are all untouched. */}
          {!gone && (
            <>
              <div className="adm-sec" style={{ margin: '24px 0 10px', border: 0, paddingBottom: 0 }}>
                <h2>On the public lineup</h2>
                <span className="c">{offLineup ? 'Hidden' : 'Listed'}</span>
              </div>
              {offLineup ? (
                <>
                  <p className="adm-note">
                    Taken off {booking.lineupHiddenAt ? fmtDateTime(booking.lineupHiddenAt) : ''}
                    {booking.lineupHiddenBy ? ` by ${booking.lineupHiddenBy}` : ''}
                    {booking.lineupHiddenReason ? ` · ${booking.lineupHiddenReason}` : ''}.
                    They still hold their space and their pay link still works.
                  </p>
                  <form action={setLineupVisibility}>
                    <input type="hidden" name="bookingId" value={booking.id} />
                    <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                    <input type="hidden" name="hide" value="0" />
                    <SubmitButton className="adm-btn-q">Put them back on the lineup</SubmitButton>
                  </form>
                </>
              ) : (
                <form action={setLineupVisibility}>
                  <input type="hidden" name="bookingId" value={booking.id} />
                  <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                  <input type="hidden" name="hide" value="1" />
                  <label className="adm-field" htmlFor="lr">
                    <span className="lb">Why they come off</span>
                    <input className="inp" id="lr" name="reason" type="text" autoComplete="off"
                      placeholder="Goes in the audit log" />
                    <span className="hint">
                      Takes them off {'/makers'} only. They keep their space, their pay link
                      keeps working, and one press puts them back.
                    </span>
                  </label>
                  <SubmitButton className="adm-btn-q">Take them off the lineup</SubmitButton>
                </form>
              )}
            </>
          )}

          {/* ── taking the space back ──
              Folded away and the only red control on the page. A space taken
              back from somebody who was told they were in is a decision that
              has to be explainable in November, so the reason is required. */}
          {!gone && (
            <details className="adm-danger">
              <summary>Remove {vendor.shopName} from the show</summary>
              <p className="adm-note">
                The space goes back into the pool, the pay link stops taking money, and the
                reason is written to the audit log. Nothing is sent to the maker: that note is
                yours to write.
              </p>
              <form action={cancelBooking}>
                <input type="hidden" name="bookingId" value={booking.id} />
                <input type="hidden" name="back" value={`/admin/roster/${booking.id}`} />
                <label className="adm-field" htmlFor="why">
                  <span className="lb">Why this space is being taken back</span>
                  <input className="inp" id="why" name="reason" required minLength={3}
                    maxLength={200} autoComplete="off" placeholder="Dropped out, 3 Oct" />
                </label>
                {frozen && (
                  <label className="adm-check" htmlFor="confirmPaid">
                    <input type="checkbox" id="confirmPaid" name="confirmPaid" />
                    <span>
                      {usd(ledger.paidCents)} has been paid. Refund it in Stripe or send it back
                      by hand first: removing them here does not.
                    </span>
                  </label>
                )}
                <SubmitButton className="adm-btn-danger">
                  {frozen ? 'Remove' : 'Release'}
                  <span className="adm-sr"> {vendor.shopName}&rsquo;s space</span>
                </SubmitButton>
              </form>
            </details>
          )}

          {gone && (
            <p className="adm-note" style={{ marginTop: 24 }}>
              This booking was {booking.status === 'forfeited' ? 'forfeited' : 'released'}, so
              the space is back in the pool. The invoice and its history stay here.
            </p>
          )}

          <div className="adm-foot">
            <p className="adm-note">
              <strong>Everything here saves and stays on this maker.</strong> Nothing bounces you
              back to the list any more, so you can work through one maker in one place.
            </p>
            <p className="adm-note">
              <strong>Commission is snapshotted on the booking</strong> and never changes.
              Changing the show rate later has no effect on what this maker was promised.
            </p>
          </div>
        </div>

        {/* ── the money rail ── */}
        <aside className="adm-rail" aria-label="Payment and the link">
          <span className="k">Booth fee</span>
          <table className="adm-fx" style={{ marginTop: 10 }}>
            <tbody>
              <Row k="Status">
                <span className="adm-st" data-warn={paid || inFlight || gone ? undefined : '1'}>
                  {gone ? 'Released' : paid ? 'Paid' : inFlight ? 'Clearing' : 'Not paid'}
                </span>
                <span className="adm-sub2">
                  {/* A released booking has no deadline left to print, and
                      printing one read as a maker who was late. What it may
                      still have is money that arrived, which the row below
                      says, and a reason, which the history says. */}
                  {gone
                    ? 'The space is back in the pool.'
                    : paid
                      ? [booking.paidAt && fmtDateTime(booking.paidAt), viaLabel(booking.paidVia)]
                        .filter(Boolean).join(' · ')
                      : inFlight
                        ? `${viaLabel(booking.paidVia ?? 'bank')}, about 4 business days`
                        : `Due ${fmtDateTime(booking.paymentDueAt)}`}
                </span>
              </Row>
              <Row k="Received" n={usd(booking.amountPaidCents ?? 0)}>
                {booking.amountPaidCents
                  ? 'What Stripe or a person recorded as arriving.'
                  : 'Nothing recorded against this booking yet.'}
              </Row>
              <Row k="Stripe">
                {booking.stripeSessionId
                  ? 'A checkout was started.'
                  : 'No checkout started.'}
                {booking.stripePaymentIntentId && (
                  <span className="adm-sub2">A payment intent exists.</span>
                )}
              </Row>
              <Row k="Their link">
                {booking.linkSentAt
                  ? `Marked sent ${fmtDateTime(booking.linkSentAt)}`
                  : 'Nobody has marked it sent.'}
                {booking.linkSentBy && <span className="adm-sub2">by {booking.linkSentBy}</span>}
              </Row>
              <Row k="Fee email">
                {booking.feeEmailAt
                  ? `Sent ${fmtDateTime(booking.feeEmailAt)}`
                  : 'Not sent from here.'}
              </Row>
              {booking.saidSentAt && (
                <Row k="They say">
                  Sent {booking.saidSentVia === 'zelle' ? 'a Zelle' : 'a Venmo'}
                  <span className="adm-sub2">
                    {fmtDateTime(booking.saidSentAt)} · the note reads {booking.vendorCode}
                  </span>
                </Row>
              )}
            </tbody>
          </table>

        </aside>
      </div>
    </>
  )
}
