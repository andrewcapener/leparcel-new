import Link from 'next/link'
import { eq, asc } from 'drizzle-orm'
import { db } from '@/db'
import { activeShow, activeSpaceTypes } from '@/db/queries'
import { ledgerFor, standing } from '@/server/modules/payments/ledger'
import { bookings, vendors, applications, spaceTypes, bookingCharges } from '@/db/schema'
import {
  markPaid, forfeitOverdueBookings, markLinkSent, setBoothPrice, setBoothSpace, cancelBooking,
  addBoothCharge, voidBoothCharge,
} from '@/app/actions'
import { PayLink } from './PayLink'
import { siteUrl } from '@/lib/site-url'
import { usd, splitCommission, bpsLabel } from '@/lib/money'
import { holdsSpace, isPaid, isForfeitable, needsChasing } from '@/server/modules/payments/booking-status'
import { payingAccount } from '@/server/modules/payments/share-payouts'
import { viaLabel, makerSignal, type MakerSignal } from '@/server/modules/payments/paid-via'
import { permitState, permitCleared } from '@/server/modules/compliance/permit'
import { connectState, owesPayoutSetup, type ConnectState } from '@/server/modules/payments/connect'
import { fmtDateTime, fmtRange } from '@/lib/dates'
import { PageHead, Stats, Stat, Progress, Tabs, Tab } from '../ui'
import {
  asFee, asTrack, FEE_FILTERS, FEE_LABEL, feeBucket, filterWords, isFiltered,
  matchesFee, matchesTrack, TRACK_FILTERS, TRACK_LABEL,
} from '@/server/modules/roster/filters'
import { SubmitButton } from '../Pending'

export const dynamic = 'force-dynamic'

/**
 * The run-up screen. Between acceptance and load-in the only questions are
 * who has paid, whose paperwork is missing, and who cannot be let in the
 * door yet. So the page leads with those answers, then sorts every row that
 * needs a human above every row that does not.
 */

/* PII (CLAUDE.md rule 9). A seller's permit number is a taxpayer identifier
   and this screen is read at a table on load-in day with makers standing at
   it. Staff only ever need the last four to match a row against a document,
   so that is all that renders until someone asks for the rest. The dot group
   is a fixed four so the mask does not publish the length of the number. */
const maskPermit = (permit: string) => `•••• ${permit.trim().slice(-4)}`

const COLS = 8

/**
 * What the maker has done, in the words the screen can honestly use.
 *
 * "Opened" is not among them. Nothing in this codebase writes a row when a
 * maker views their pay page or signs in, so the only evidence of a maker is
 * a write they caused: a Checkout Session, an "I have sent it", or money. A
 * quiet row may mean the email never arrived and may mean they read it on the
 * bus and forgot. The screen says which of those it cannot tell.
 *
 * Empty once the money is in. The fee column has already said so, and the
 * route it came by is not always the link: a Venmo is paid in an app.
 */
function signalWords(sig: MakerSignal): string {
  switch (sig) {
    case 'said': return 'Used it, says they sent the money'
    case 'started': return 'Opened Stripe, did not finish'
    case 'nothing': return 'Nothing back from them yet'
    default: return ''
  }
}

/**
 * Mark paid, with the route it came by.
 *
 * One component in two places, the match queue and the roster row, because
 * two copies of a money form is how the two drift apart. The route defaults
 * to whatever the maker said when they pressed "I have sent it", so matching
 * a Venmo against an MM code stays one click.
 *
 * Stripe's two routes are not offered here. A card or a transfer is confirmed
 * by a verified webhook and never by a person (rule 5).
 */
function MarkPaid({
  slot, bookingId, shopName, said,
}: {
  /** Which of the two places this is, so the ids stay unique on the page. */
  slot: 'row' | 'queue'
  bookingId: string
  shopName: string
  said: string | null
}) {
  const id = `via-${slot}-${bookingId}`
  return (
    <form action={markPaid} className="adm-paid">
      <input type="hidden" name="bookingId" value={bookingId} />
      <label className="adm-sr" htmlFor={id}>How {shopName} paid</label>
      <select className="inp" id={id} name="via" defaultValue={said ?? ''} required>
        <option value="">Paid how?</option>
        <option value="venmo">Venmo</option>
        <option value="zelle">Zelle</option>
        <option value="other">Cash, check, other</option>
      </select>
      <SubmitButton className="adm-btn-q">
        Mark paid
        <span className="adm-sr"> for {shopName}</span>
      </SubmitButton>
    </form>
  )
}

export default async function Roster({
  searchParams,
}: {
  searchParams: Promise<{
    price?: string; release?: string; track?: string; fee?: string
    charge?: string; space?: string
  }>
}) {
  const sp = await searchParams
  const show = await activeShow()
  if (!show) throw new Error('No active show. Run `npm run db:seed`.')

  const everyone = await db
    .select({ booking: bookings, vendor: vendors, app: applications, space: spaceTypes })
    .from(bookings)
    .innerJoin(vendors, eq(bookings.vendorId, vendors.id))
    .innerJoin(applications, eq(bookings.applicationId, applications.id))
    .innerJoin(spaceTypes, eq(bookings.spaceTypeId, spaceTypes.id))
    .where(eq(bookings.showId, show.id))
    .orderBy(asc(bookings.vendorCode))

  /* Every line added to or taken off a booking since it was made, grouped by
     booking. Voided ones come too: an invoice that quietly loses a line is
     one nobody can reconcile in December (rule 3). */
  const charges = await db
    .select()
    .from(bookingCharges)
    .orderBy(asc(bookingCharges.createdAt))
  const chargesFor = new Map<string, typeof charges>()
  for (const c of charges) {
    const list = chargesFor.get(c.bookingId) ?? []
    list.push(c)
    chargesFor.set(c.bookingId, list)
  }

  /* Every space still on offer, for the per-row space picker. Withdrawn ones
     keep their rows so an existing booking can still resolve, and this list
     is what a maker can be MOVED to, so it is the active ones only. */
  const spaceChoices = await activeSpaceTypes(show.id)

  /* Hillary runs outdoor, Elise runs indoor, and on payment week each of them
     is asking "who on MY list has not paid". The filter narrows the WHOLE
     page rather than just the table, because a count that answers for the
     show while the table answers for one track is worse than no count. */
  const track = asTrack(sp.track)
  const fee = asFee(sp.fee)
  const filtered = isFiltered(track, fee)
  const rows = everyone.filter(
    (r) => matchesTrack(r.space.track, track) && matchesFee(r.booking.status, fee),
  )
  /* Links that keep the other axis where it is, so the two strips compose. */
  const to = (t: string, f: string) => {
    const q = new URLSearchParams()
    if (t !== 'all') q.set('track', t)
    if (f !== 'all') q.set('fee', f)
    const s = q.toString()
    return s ? `/admin/roster?${s}` : '/admin/roster'
  }

  const confirmed = rows.filter((r) => isPaid(r.booking.status))
  const awaiting = rows.filter((r) => needsChasing(r.booking.status))
  /* Authorised, money in transit. Not collected, not chased, and not a
     problem: a bank transfer takes about four business days to land. */
  const clearing = rows.filter((r) => r.booking.status === 'payment_processing')
  /* Past their window with nothing started. The acceptance email promised
     these spaces go back into the pool, and until now nothing did it. */
  const overdue = rows.filter(
    (r) => isForfeitable(r.booking.status, r.booking.paymentDueAt, new Date().toISOString(),
      r.booking.saidSentAt, r.booking.priceCents + r.booking.addonsCents),
  )
  const collected = confirmed.reduce((a, r) => a + r.booking.priceCents, 0)
  const outstanding = awaiting.reduce((a, r) => a + r.booking.priceCents, 0)

  /* ── the compliance gate ──
     CDTFA Publication 111: "You may not rent space to sellers unless they give
     you the written documentation described in this publication," and the
     operator "may be required to pay a penalty of up to $1,000 for each seller
     for which you did not keep records if that person is required to hold a
     seller's permit and does not hold a valid permit."

     The obligation attaches to RENTING SPACE, which is why this lives here and
     not on the application form. A maker who never gets accepted never rents
     space, so their paperwork was never Mermade's problem. A confirmed booking
     without documentation is. Retain for four years. */
  const documented = (a: typeof rows[number]['app']) =>
    /* Was `Boolean(sellerPermit) || occasionalSeller`, which counted a maker
       who answered "I am an occasional seller" as never asked, because
       nothing in the application sets occasionalSeller. permitState reads
       what they actually told us. */
    permitCleared(permitState({
      track: a.track, permitStatus: a.permitStatus,
      sellerPermit: a.sellerPermit, occasionalSeller: a.occasionalSeller,
    }))
  const undocumented = rows.filter((r) => !documented(r.app))
  /* Accepted, holding a space, and nobody has ticked that they were told.
     This replaced a "certificate due" count: insurance is recommended rather
     than required, and the application form stopped asking, so that number
     could only ever have been zero. This one is the real gap under manual
     acceptance, where no email goes out on its own and a maker can be
     accepted, never written to, and released for not paying. */
  const notTold = rows.filter(
    (r) => holdsSpace(r.booking.status) && r.booking.payToken && !r.booking.linkSentAt,
  )

  /* Who can actually be PAID when the show closes. The other direction from
     everything else on this page, and the one with a quiet deadline: nothing
     here blocks load-in, so a maker who never finishes Stripe sells happily in
     November and is then owed money we cannot send. The count is here so that
     is visible in October rather than discovered on statement day.

     Indoor only. An outdoor maker takes their own money at their own tent and
     is never owed a cent, so counting them would report a gap that is not one. */
  const owedMoney = rows.filter((r) => holdsSpace(r.booking.status) && owesPayoutSetup(r.space.track))
  /* A maker paid through another maker's account is as ready as that account
     is. Counting her own empty columns would report a gap that nobody can
     close, because there is nothing for her to do. */
  const owners = new Map(rows.map((r) => [r.vendor.id, r.vendor] as const))
  /* The MM number to print for an account's owner. It lives on the booking,
     not the vendor, because a maker's number is per show. */
  const codeOf = new Map(rows.map((r) => [r.vendor.id, r.booking.vendorCode] as const))
  const payoutOf = (v: typeof rows[number]['vendor']): ConnectState =>
    connectState(payingAccount(v, owners))
  const payable = owedMoney.filter((r) => payoutOf(r.vendor) === 'ready')
  /* Only counted while makers are actually being asked. Off, this tile would
     read "0 of 9" every day and teach staff to ignore a number that is going
     to matter later. */
  const asking = show.payoutSetup === 'on'
  /* Makers who say they sent a Venmo or Zelle and have not been matched yet.
     This is the queue the girls actually work: open the app, find the MM code
     in the note, press Mark paid. */
  const toMatch = rows
    .filter((r) => r.booking.saidSentAt && !isPaid(r.booking.status))
    /* Oldest claim first. A maker who said she sent it on Monday has been
       waiting longest to stop being on a chase list. */
    .sort((a, b) => (a.booking.saidSentAt ?? '').localeCompare(b.booking.saidSentAt ?? ''))

  /* ── who has actually done something ──
     The question Drew asks on payment morning: has anyone clicked through?
     Nothing in this codebase records a page view or a maker sign-in, so
     nobody can be shown as having "opened" their link. What can be shown is
     what a maker DID, each one a write only they could have caused: a Stripe
     Checkout they started, a Venmo they say they sent, or money that landed.
     `notTold` above is the other half and is the opposite fact: a person
     ticking a box to say they wrote an email.

     Counted only against makers who WERE told. A maker nobody has written to
     has no link to have used, and putting them here would read as "ignoring
     us" when nothing was ever sent. */
  const silent = rows.filter(
    (r) => needsChasing(r.booking.status) && r.booking.linkSentAt
      && makerSignal(r.booking) === 'nothing',
  )

  /* ── where the money came in ──
     Four routes and four different places they land: Stripe for a card and a
     transfer, somebody's phone for a Venmo, the bank for a Zelle. The booking
     is the only record that sees all four, so this is the only place the split
     can be read at a glance.

     Summed on priceCents, the same basis as `collected` above, so these add up
     to the figure on the bar rather than quietly disagreeing with it. Rows
     paid before the route was recorded are their own group and say so: a
     guessed route here is a wrong number somebody reconciles against. */
  const byRoute = ['card', 'bank', 'venmo', 'zelle', 'other', null]
    .map((via) => {
      const hit = confirmed.filter((r) => (r.booking.paidVia ?? null) === via)
      return {
        via, n: hit.length,
        cents: hit.reduce((a, r) => a + r.booking.priceCents, 0),
      }
    })
    .filter((g) => g.n > 0)
  const clearingCents = clearing.reduce((a, r) => a + r.booking.priceCents, 0)

  // The show's booth-fee picture: expected counts every live booking
  // (confirmed and awaiting); collected counts only the paid ones.
  const expected = rows
    .filter((r) => holdsSpace(r.booking.status))
    .reduce((sum, r) => sum + r.booking.priceCents, 0)

  // What the register will do to a $100 indoor sale, at the rate each booking
  // snapshotted. Never recompute from the show: the snapshot is the promise.
  const example = confirmed[0]
    ? splitCommission(10_000, confirmed[0].booking.commissionBps)
    : null

  /* Sort order is the whole point of the screen. Blocked before unpaid,
     everything else last, and Mermade ID inside each band so a row stays
     where you last saw it. Insurance used to sit between them and no longer
     ranks at all: nobody is chased for it. */
  const rank = (r: typeof rows[number]) => {
    /* Released and forfeited first, out of the way: they hold no space, so
       ranking them on paperwork or payment would file them under "clear for
       load-in", which is where a released maker sat until this was fixed. */
    if (!holdsSpace(r.booking.status)) return 3
    if (!documented(r.app)) return 0
    if (needsChasing(r.booking.status)) return 1
    return 2
  }
  const ordered = [...rows].sort(
    (a, b) => rank(a) - rank(b) || a.booking.vendorCode.localeCompare(b.booking.vendorCode),
  )
  /* 2 is the "nothing outstanding" band. It used to be 3, when a missing
     certificate of insurance sat between unpaid and clear. */
  const needsAction = ordered.filter((r) => rank(r) < 2)
  const clear = ordered.filter((r) => rank(r) === 2)
  const gone = ordered.filter((r) => rank(r) === 3)

  const row = ({ booking, vendor, app, space }: typeof rows[number]) => {
    /* What this booking is worth NOW: the space, plus add-ons, plus every
       line still standing, against what has actually arrived. */
    const mine = chargesFor.get(booking.id) ?? []
    const ledger = ledgerFor({
      priceCents: booking.priceCents,
      addonsCents: booking.addonsCents,
      amountPaidCents: booking.amountPaidCents,
      charges: mine.map((c) => ({
        id: c.id, description: c.description, amountCents: c.amountCents, voidedAt: c.voidedAt,
      })),
    })
    const owesMore = standing(ledger) === 'owes_more'
    const overpaid = standing(ledger) === 'overpaid'

    const paid = booking.status === 'confirmed'
    /* Authorised and on its way. Not paid, and emphatically not "awaiting":
       this maker did everything asked of them and Stripe is taking its four
       business days. The cell used to read Awaiting with a warning mark on
       it, which sent somebody chasing a maker who had already paid. */
    const inFlight = booking.status === 'payment_processing'
    /* Released or forfeited: this row holds no space at all, so it is not
       "clear" for anything and nobody should be chasing it either. */
    const gone = !holdsSpace(booking.status)
    const permit = app.sellerPermit.trim()
    return (
      <tr key={booking.id}>
        <td><span className="adm-code">{booking.vendorCode}</span></td>

        <td>
          {/* The way into one maker. Everything on this row and nothing that
              fits in it: the whole invoice, the lines, the audit log, and the
              controls with room to breathe. */}
          <Link className="adm-nm" href={`/admin/roster/${booking.id}`}>{vendor.shopName}</Link>
          <span className="adm-sub2">{vendor.email}<br />{app.category}</span>
        </td>

        <td className="c-1">
          {space.label}
          {/* Under the space, so it says the space's track. It read the
              application's, which is what she asked for and not where she
              ended up. */}
          <span className="adm-sub2">{space.track}</span>
          {/* Same disclosure as the fee, for the same reason: a footprint is
              what the floor plan and the load-in are built from, so it should
              be changeable without a database, and not by leaning on a
              keyboard. Only the spaces on this maker's own track are offered.
              The fee does not follow: it carries credits and discounts the
              list price knows nothing about. */}
          {!paid && booking.status !== 'payment_processing' && (
            <details className="adm-mask">
              <summary>
                <span className="mk">Change</span>
                <span className="adm-sr"> the space for {vendor.shopName}</span>
              </summary>
              <form action={setBoothSpace}>
                <input type="hidden" name="bookingId" value={booking.id} />
                <label className="adm-sr" htmlFor={`s-${booking.id}`}>New space</label>
                <select className="inp" id={`s-${booking.id}`} name="spaceTypeId"
                  defaultValue={booking.spaceTypeId}>
                  {spaceChoices
                    .filter((t) => t.track === space.track)
                    .map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label} (lists at {usd(t.priceCents)})
                      </option>
                    ))}
                </select>
                <label className="adm-sr" htmlFor={`sr-${booking.id}`}>Why</label>
                <input className="inp" id={`sr-${booking.id}`} name="reason" type="text"
                  placeholder="Why (goes in the audit log)" />
                <SubmitButton className="adm-btn-q">Save space</SubmitButton>
              </form>
              <span className="adm-sub2">
                The fee stays {usd(booking.priceCents)} until you change it too.
              </span>
            </details>
          )}
        </td>

        <td className="r">
          <span className="adm-money">{usd(ledger.totalCents)}</span>
          {/* A booking that changed after it was paid. The loudest thing on
              the row, because a maker who owes another $450 looks exactly
              like a maker who owes nothing until somebody says so. */}
          {owesMore && (
            <span className="adm-sub2"><strong>{usd(ledger.balanceCents)} still owed</strong></span>
          )}
          {overpaid && (
            <span className="adm-sub2">
              <strong>{usd(-ledger.balanceCents)} overpaid.</strong> Refund or credit, your call.
            </span>
          )}
          <span className="adm-sub2">
            {/* What she DOES, which is where her booked space is, not what
                she applied as. Sunsea applied indoor and stands outdoors. */}
            {space.track === 'outdoor' ? 'no commission' : `${bpsLabel(booking.commissionBps)} commission`}
          </span>
          {/* Most fees are the list price. This is for the one or two that are
              not, and it is deliberately a disclosure rather than a field
              sitting open: a booth fee is not something to change by leaning
              on a keyboard. Gone once money has moved, because an edit then
              only makes the record disagree with the bank. */}
          {!paid && booking.status !== 'payment_processing' && (
            <details className="adm-mask adm-price">
              <summary>
                <span className="mk">Change</span>
                <span className="adm-sr"> the booth fee for {vendor.shopName}</span>
              </summary>
              {/* The space alone is what this box edits, and it is often not
                  what the maker sees. Kelly's Coastal Creations had an $850
                  space and $100 of add-ons, so staff typed 850 into here
                  three times and the maker went on being shown $950. The sum
                  is spelled out rather than left to be worked out. */}
              <p className="adm-breakdown">
                <span>Space {usd(booking.priceCents)}</span>
                {booking.addonsCents > 0 && <span>Add-ons {usd(booking.addonsCents)}</span>}
                {ledger.active.length > 0 && (
                  <span>
                    {ledger.active.length} line{ledger.active.length > 1 ? 's' : ''}{' '}
                    {usd(ledger.totalCents - booking.priceCents - booking.addonsCents)}
                  </span>
                )}
                <strong>The maker sees {usd(ledger.totalCents)}</strong>
              </p>
              <form action={setBoothPrice}>
                <input type="hidden" name="bookingId" value={booking.id} />
                <label className="adm-sr" htmlFor={`p-${booking.id}`}>New space fee in dollars</label>
                <input className="inp" id={`p-${booking.id}`} name="dollars" type="text"
                  inputMode="decimal" defaultValue={(booking.priceCents / 100).toFixed(2)} />
                <label className="adm-sr" htmlFor={`r-${booking.id}`}>Why</label>
                <input className="inp" id={`r-${booking.id}`} name="reason" type="text"
                  placeholder="Why (goes in the audit log)" />
                <SubmitButton className="adm-btn-q">Save fee</SubmitButton>
              </form>
              {booking.priceVersion > 1 && (
                <span className="adm-sub2">Changed {booking.priceVersion - 1}x</span>
              )}
            </details>
          )}

          {/* Adding to an invoice works whether or not she has paid, which is
              the whole point: a second day, a corner, priority placement, a
              smaller booth. The fee above is the space and stays frozen once
              money moves; these are everything that happened since. */}
          <details className="adm-mask">
            <summary>
              <span className="mk">{mine.length > 0 ? `Invoice (${ledger.active.length})` : 'Add to invoice'}</span>
              <span className="adm-sr"> for {vendor.shopName}</span>
            </summary>

            {mine.length > 0 && (
              <ul className="adm-lines">
                {mine.map((c) => (
                  <li key={c.id} className={c.voidedAt ? 'off' : undefined}>
                    <span>{c.description}</span>
                    <span className="adm-money">{usd(c.amountCents)}</span>
                    {c.voidedAt ? (
                      <span className="adm-sub2">taken off</span>
                    ) : (
                      <form action={voidBoothCharge}>
                        <input type="hidden" name="chargeId" value={c.id} />
                        <input className="inp" name="reason" type="text" placeholder="Why" />
                        <SubmitButton className="adm-btn-q">Take off</SubmitButton>
                      </form>
                    )}
                  </li>
                ))}
              </ul>
            )}

            <form action={addBoothCharge}>
              <input type="hidden" name="bookingId" value={booking.id} />
              <label className="adm-sr" htmlFor={`cd-${booking.id}`}>What it is for</label>
              <input className="inp" id={`cd-${booking.id}`} name="description" type="text"
                placeholder="Sunday booth, corner, priority" required />
              <label className="adm-sr" htmlFor={`ca-${booking.id}`}>Amount in dollars</label>
              <input className="inp" id={`ca-${booking.id}`} name="dollars" type="text"
                inputMode="decimal" placeholder="450.00 or -450.00" required />
              <label className="adm-sr" htmlFor={`cr-${booking.id}`}>Why</label>
              <input className="inp" id={`cr-${booking.id}`} name="reason" type="text"
                placeholder="Why (goes in the audit log)" />
              <SubmitButton className="adm-btn-q">Add line</SubmitButton>
            </form>
            <span className="adm-sub2">
              A minus takes it off. Her pay link then asks for {usd(Math.max(0, ledger.balanceCents))},
              not the whole fee again.
            </span>
          </details>
        </td>

        <td className="c-2">
          {/* Three states, in words, never by colour alone (WCAG 2.2 AA). */}
          {/* "Awaiting" read as "paid, still processing" to the person who
              works this screen every day, which is the opposite of what it
              means and would stop her chasing the only people who need it.
              "Not paid" cannot be read the other way round. */}
          <span className="adm-st" data-warn={paid || inFlight || gone ? undefined : '1'}>
            {gone ? 'Released' : paid ? 'Paid' : inFlight ? 'Clearing' : 'Not paid'}
          </span>
          <span className="adm-sub2">
            {paid
              /* How it arrived, beside when. The four routes land in four
                 different places and this is the only record that has all
                 of them. A booking paid before the route was recorded says
                 so rather than being assigned one. */
              ? [booking.paidAt && fmtDateTime(booking.paidAt), viaLabel(booking.paidVia)]
                .filter(Boolean).join(' · ')
              : inFlight
                ? `${viaLabel(booking.paidVia ?? 'bank')}, about 4 business days`
                : `due ${fmtDateTime(booking.paymentDueAt)}`}
          </span>
        </td>

        <td className="c-1">
          <span className="adm-tags">
            {!documented(app) && <span className="adm-tag" data-warn="1">Blocks load-in</span>}
            {/* What they told us, which until now was invisible here: the old
                tag was keyed on occasionalSeller, a field the application
                never sets, so it could not render for anybody. */}
            {(() => {
              const st = permitState({
                track: space.track, permitStatus: app.permitStatus,
                sellerPermit: app.sellerPermit, occasionalSeller: app.occasionalSeller,
              })
              if (st === 'on_file') return <span className="adm-tag">Permit on file</span>
              if (st === 'occasional_documented') return <span className="adm-tag">410-D on file</span>
              if (st === 'occasional_declared') return <span className="adm-tag" data-warn="1">Send the 410-D</span>
              if (st === 'unsure') return <span className="adm-tag" data-warn="1">Asked for help</span>
              if (st === 'promised') return <span className="adm-tag" data-warn="1">Number promised</span>
              if (st === 'unanswered') return <span className="adm-tag" data-warn="1">Never asked</span>
              return null
            })()}
            {/* Shown when they have it, not when they lack it. A warning tag
                for an optional thing sends somebody chasing it. */}
            {app.hasCoi && <span className="adm-tag">Insured</span>}
            {/* The maker's own word that a Venmo or Zelle is on its way. It
                confirms nothing, so it is a prompt to go and look rather than
                a status: check the app, then Mark paid. It also keeps the row
                off the release list, because releasing somebody who really did
                pay is the one mistake here that no apology undoes. */}
            {booking.saidSentAt && !paid && (
              <span className="adm-tag" data-warn="1">
                Says {booking.saidSentVia === 'zelle' ? 'Zelle' : 'Venmo'} sent
                {` ${fmtDateTime(booking.saidSentAt)}`}
              </span>
            )}
            {/* Getting paid. Indoor only, and never a "blocks load-in" tag:
                this holds up their money, not their table. It earns a warning
                mark anyway, because the cost of noticing in November is a
                maker who sold all weekend and cannot be sent their share. */}
            {asking && owesPayoutSetup(space.track) && (() => {
              const st = payoutOf(vendor)
              /* Whose account it is, when it is not hers. Said on the row and
                 not only on the page behind it, because a staff member who
                 has just set this up wants to see that it took without
                 opening anybody, and because "Payouts ready" on a maker who
                 never connected anything reads as a bug otherwise. */
              const via = vendor.payoutsViaVendorId
                ? ` via ${codeOf.get(vendor.payoutsViaVendorId) ?? 'another maker'}`
                : ''
              if (st === 'ready') return <span className="adm-tag">Payouts ready{via}</span>
              if (st === 'in_review') return <span className="adm-tag">Payouts in review{via}</span>
              if (st === 'disabled') return <span className="adm-tag" data-warn="1">Payouts on hold{via}</span>
              if (st === 'unfinished') return <span className="adm-tag" data-warn="1">Payouts unfinished{via}</span>
              return <span className="adm-tag" data-warn="1">No payout account{via}</span>
            })()}
          </span>
          {permit && (
            /* Revealed one row at a time, by an explicit click, and never
               opened by default. See maskPermit above. */
            <details className="adm-mask" style={{ marginTop: 8 }}>
              <summary>
                <span className="mk">{maskPermit(permit)}</span>
                <span className="adm-sr">
                  Reveal the seller&rsquo;s permit number for {vendor.shopName}
                </span>
              </summary>
              <span className="fu">{permit}</span>
            </details>
          )}
        </td>

        <td className="c-2">
          {booking.payToken ? (
            <>
              <PayLink
                url={`${siteUrl()}/pay/${booking.payToken}`}
                sent={Boolean(booking.linkSentAt)}
              />
              <form action={markLinkSent} style={{ marginTop: 6 }}>
                <input type="hidden" name="bookingId" value={booking.id} />
                {booking.linkSentAt && <input type="hidden" name="undo" value="1" />}
                <SubmitButton className="adm-btn-q">
                  {booking.linkSentAt ? 'Sent, undo' : 'Mark sent'}
                  <span className="adm-sr"> for {vendor.shopName}</span>
                </SubmitButton>
              </form>
              <span className="adm-sub2">
                {booking.linkSentAt
                  ? `${fmtDateTime(booking.linkSentAt)}${booking.linkSentBy ? ` by ${booking.linkSentBy}` : ''}`
                  : 'Not told yet'}
              </span>
              {/* The line above is staff saying they wrote. This one is the
                  maker doing something, which is a different fact and the one
                  Drew is asking for. Nothing here records a page view, so it
                  never claims they opened anything. */}
              {signalWords(makerSignal(booking)) && (
                <span className="adm-sub2">{signalWords(makerSignal(booking))}</span>
              )}
            </>
          ) : (
            /* Booked before payment links existed. The portal still works for
               them: they sign in at /account and the invoice is there. */
            <span className="adm-sub2">Portal only</span>
          )}
        </td>

        <td className="r">
          {/* Nothing to press on a transfer in flight. Mark paid refuses a
              booking that is not awaiting_payment, so the button was already
              doing nothing there, silently, next to a maker who had paid. */}
          {/* `!gone` as well, which it was missing: a released or forfeited
              space is none of paid, clearing or awaiting, so Mark paid was
              being offered on a booking nobody holds. The action refuses it,
              so nothing could go wrong, but a control that does nothing is
              how a screen teaches somebody not to trust it. */}
          {!paid && !inFlight && !gone && (
            <MarkPaid slot="row" bookingId={booking.id} shopName={vendor.shopName}
              said={booking.saidSentVia} />
          )}

          {/* Behind a disclosure, because taking a space back from somebody who
              was told they were in is not a thing to do with one stray click
              next to Mark paid. The reason is required and goes in the audit
              log.

              It is offered whatever the fee has done, which it was not before:
              the whole block sat behind "not paid", so a maker who had paid and
              then dropped out could not be taken off the roster at all, and
              there was nothing on screen to say why not. Makers do drop out
              after paying. */}
          {!gone && (
            <details className="adm-mask adm-mask--danger" style={{ marginTop: 8 }}>
              {/* One wording for one action. It said "Release" for an unpaid
                  maker and "Remove" for a paid one, so there was not a single
                  word to look for, and both sat in small grey type beside
                  "Change fee" and "Invoice", which look exactly the same.
                  Staff could not find it: "I still can't remove someone from
                  the show." It names the maker and it is the one control in
                  this column that is not grey. */}
              <summary>Remove {vendor.shopName} from the show</summary>
              <form action={cancelBooking} className="adm-paid" style={{ marginTop: 6 }}>
                <input type="hidden" name="bookingId" value={booking.id} />
                <label className="adm-sr" htmlFor={`why-${booking.id}`}>
                  Why {vendor.shopName} is losing this space
                </label>
                <input
                  className="inp" id={`why-${booking.id}`} name="reason" required
                  minLength={3} maxLength={200} placeholder="Why?"
                />
                {(paid || inFlight) && (
                  /* The second yes. Nothing here moves money: this says the
                     refund is somebody's job and they know it. */
                  <label className="adm-check" htmlFor={`rf-${booking.id}`}>
                    <input type="checkbox" id={`rf-${booking.id}`} name="confirmPaid" />
                    <span>
                      {usd(ledger.paidCents)} has been paid. Refund it in Stripe or send it
                      back by hand first: removing them here does not.
                    </span>
                  </label>
                )}
                <SubmitButton className="adm-btn-q">
                  {paid || inFlight ? 'Remove' : 'Release'}
                  <span className="adm-sr"> {vendor.shopName}&rsquo;s space</span>
                </SubmitButton>
              </form>
            </details>
          )}
        </td>
      </tr>
    )
  }

  return (
    <>
      <PageHead
        title="Roster"
        sub={filtered
          /* Say what is being shown AND out of how many, so a narrowed page
             can never be mistaken for the whole show. */
          ? `${rows.length} of ${everyone.length} · ${filterWords(track, fee)} · ${show.name}`
          : `${rows.length} ${rows.length === 1 ? 'space held' : 'spaces held'} for ${show.name} · ${fmtRange(show.startsOn, show.endsOn)} · ${show.venueName}`}
      />

      {/* Adding a maker by hand used to take a row in the left column, which
          is a lot of permanent furniture for something done a handful of
          times a season. It belongs here, on the roster it adds to, which is
          also where somebody is standing when they find they need it. */}
      <p className="adm-sub2" style={{ margin: '0 0 1rem' }}>
        Somebody missing? <Link href="/admin/roster/add">Add a maker by hand</Link>.
      </p>

      {/* Two strips that compose: pick a track, pick a fee state, and each
          link keeps the other where it is. Counts come from the whole show,
          so a filter never hides how much it is hiding. */}
      <Tabs label="Filter the roster by track">
        {TRACK_FILTERS.map((t) => (
          <Tab
            key={t} href={to(t, fee)} label={TRACK_LABEL[t]} on={track === t}
            count={everyone.filter(
              (r) => matchesTrack(r.space.track, t) && matchesFee(r.booking.status, fee),
            ).length}
          />
        ))}
      </Tabs>

      <Tabs label="Filter the roster by fee">
        {FEE_FILTERS.map((f) => (
          <Tab
            key={f} href={to(track, f)} label={FEE_LABEL[f]} on={fee === f}
            count={everyone.filter(
              (r) => matchesTrack(r.space.track, track) && matchesFee(r.booking.status, f),
            ).length}
          />
        ))}
      </Tabs>

      {sp.release && (
        <p className="adm-note" role="status">
          {sp.release === 'done' ? 'Space released. The maker no longer holds it, their pay link stops taking money, and the reason is in the audit log. Nothing was sent to them: that note is yours to write.'
            : sp.release === 'paid' ? 'That maker has paid, so removing them needs the tick as well as the reason. Nothing was changed. Refund them first: taking them off the roster here does not move any money.'
            : sp.release === 'already' ? 'That space was already released. Nothing was changed.'
            : sp.release === 'why' ? 'Say why, in a few words. A space taken back from somebody who was told they were in is a decision that has to be explainable in November.'
            : 'No such booking. Nothing was changed.'}
        </p>
      )}

      {sp.price && (
        <p className="adm-note" role="status">
          {sp.price === 'set' ? 'Booth fee updated. The maker sees the new amount, any half-finished Stripe checkout of theirs was cancelled, and the change is in the audit log.'
            : sp.price === 'paid' ? 'That fee is already paid or clearing, so it was left alone. Changing it would only make the record disagree with the bank: that one needs a refund, not an edit.'
            : sp.price === 'same' ? 'That is already the space fee, so nothing changed. If the maker is seeing a bigger number, it is add-ons or invoice lines on top: open Invoice on their row to see the breakdown and take a line off there.'
            : sp.price === 'bad' ? 'That did not look like an amount. Nothing was changed.'
            : 'No such booking. Nothing was changed.'}
        </p>
      )}

      {/* Adding a line and moving a space both redirected here with an answer
          that nothing read, so a refusal looked exactly like a press that did
          nothing. That is the report this screen produced twice: "I keep
          changing it and she still sees the old number." Every outcome says
          something now, including the ones that worked. */}
      {sp.charge && (
        <p className="adm-note" role="status">
          {sp.charge === 'added' ? 'Line added. It is on the maker\u2019s invoice now, their pay link asks for the new balance rather than the whole fee again, and any half-finished checkout of theirs was cancelled.'
            : sp.charge === 'voided' ? 'Line taken off. It stays on the invoice as a voided row with who removed it and why, and the balance has come down.'
            : sp.charge === 'bad' ? 'That line was not added. It needs a description and an amount that is a real number of dollars, and a minus sign is how you take money off.'
            : 'No such booking or line. Nothing was changed.'}
        </p>
      )}

      {sp.space && (
        <p className="adm-note" role="status">
          {sp.space === 'set' ? 'Space changed. The fee moved with it unless it had been set by hand, and any half-finished checkout of theirs was cancelled.'
            : sp.space === 'paid' ? 'That booth fee is already paid or clearing, so the space was left alone. Moving it now would make the record disagree with the bank.'
            : sp.space === 'track' ? 'That would move the maker between indoors and outdoors, which is a different agreement and a different fee. Release the booking and rebook it instead.'
            : 'No such booking or space. Nothing was changed.'}
        </p>
      )}

      <Stats>
        <Stat
          label="Need a person" icon="clock" value={needsAction.length} unit={`of ${rows.length}`}
          warn={needsAction.length > 0}
          note={needsAction.length === 0
            ? 'Every space is paid for and documented.'
            : 'Listed first below, blocked before unpaid.'}
        />
        <Stat
          label="Blocks load-in" icon="shield" value={undocumented.length}
          warn={undocumented.length > 0}
          note="No seller's permit and no CDTFA-410-D on file."
        />
        <Stat
          label="Booth fee unpaid" icon="money" value={awaiting.length}
          /* The fixed date when the show has one, which it does for Fall 26,
             and the rolling window only as the fallback. The tile read "48
             hour window" the night all seventy eight were accepted against a
             deadline of 23 Sept, which is a different answer to the same
             question on the screen staff work from. */
          note={`${usd(outstanding)} still to come in, ${
            show.paymentDueAt ? `due ${fmtDateTime(show.paymentDueAt)}` : `${show.paymentWindowHours} hour window`
          }.`
            /* Bank transfers in flight are counted separately and never as
               unpaid: those makers already paid and Stripe takes about four
               business days to settle. Chasing them would be wrong. */
            + (clearing.length > 0
              ? ` ${clearing.length} bank transfer${clearing.length === 1 ? '' : 's'} clearing, not counted here.`
              : '')}
        />
        {asking && <Stat
          label="Can be paid" icon="money" value={payable.length} unit={`of ${owedMoney.length}`}
          warn={payable.length < owedMoney.length}
          note={owedMoney.length === 0
            ? 'No indoor spaces held yet, so nobody is owed anything.'
            : payable.length === owedMoney.length
              ? 'Every indoor maker has finished Stripe. Payouts can go out the day statements are approved.'
              : 'Indoor makers with a Stripe payout account Stripe says is ready. The rest sell fine and cannot be paid until they finish.'}
        />}
        {toMatch.length > 0 && <Stat
          label="Say they sent it" icon="money" value={toMatch.length}
          warn
          note="Venmo or Zelle the maker says is on its way. Find the MM code in the payment note, then Mark paid. These are held off the release list until you do. Worked in the queue below."
        />}
        <Stat
          label="Nothing back yet" icon="clock" value={silent.length}
          note={silent.length === 0
            ? 'Every maker who has their link has done something with it.'
            : 'Sent their link, and nothing since: no Stripe checkout started, no Venmo or Zelle claimed, no money in. Nothing here records whether they opened the page, so this counts what they did, not what they read.'}
        />
        <Stat
          label="Not told yet" icon="roster" value={notTold.length}
          note={notTold.length === 0
            ? 'Everybody holding a space has been sent their link.'
            : 'Accepted, holding a space, and nobody has marked their payment link as sent.'}
        />
      </Stats>

      <div className="adm-stats">
        <Progress
          label="Booth fees collected"
          figure={usd(collected)}
          unit={`of ${usd(expected)} expected`}
          pct={expected > 0 ? (collected / expected) * 100 : 0}
          status={example
            ? `${confirmed.length} of ${rows.length} spaces confirmed. At the snapshotted rate, a $100 indoor sale splits ${usd(example.commissionCents)} to Mermade and ${usd(example.netCents)} to the maker.`
            : `${confirmed.length} of ${rows.length} spaces confirmed.`}
          link={{ href: '/admin/show', label: 'Prices' }}
        />
      </div>

      {/* Where it came in. Four routes land in four different places and this
          is the only record that sees all four. The groups sum to the figure
          on the bar above, because both count the booth fee on the booking. */}
      <div className="adm-strip" style={{ marginTop: 14 }}>
        <span className="g">
          <span className="k">Where it came in</span>
          {byRoute.length === 0
            ? <span className="mono">nothing in yet</span>
            : byRoute.map((g) => (
                <span key={g.via ?? 'unrecorded'} className="adm-tag"
                  data-warn={g.via === null ? '1' : undefined}>
                  {viaLabel(g.via)} {g.n} · {usd(g.cents)}
                </span>
              ))}
        </span>
        {clearing.length > 0 && (
          <span className="g">
            <span className="k">Still clearing</span>
            <span className="adm-tag">
              Bank transfer {clearing.length} · {usd(clearingCents)}
            </span>
          </span>
        )}
      </div>

      {/* Hidden while a filter is on. "Release 2 spaces" under an indoor
          filter would release every overdue space in the show, indoor and
          out, because the action works from the Show record and knows
          nothing about what the page was showing. A button that does more
          than it says is worse than one you have to clear a filter to reach. */}
      {overdue.length > 0 && !filtered && (
        <>
          <div className="adm-sec" id="overdue" style={{ scrollMarginTop: '24px' }}>
            <h2>Past the payment window</h2>
            <span className="c">{overdue.length} to release</span>
          </div>
          <p className="adm-note">
            {overdue.length === 1 ? 'This maker' : 'These makers'} passed{' '}
            {show.paymentDueAt
              ? fmtDateTime(show.paymentDueAt)
              : `the ${show.paymentWindowHours} hour window`}{' '}
            without starting a payment. Releasing is always
            written to the audit log; whether it also emails them depends on{' '}
            <Link href="/admin/show">show settings</Link>, and with decision emails off it sends
            nothing and the note is yours to write. Check <em>their link</em> in the roster first:
            a maker who was never told is not really late. Nobody whose bank transfer is still
            clearing can appear here, however far past the deadline they are.
            Anyone marked <em>started a payment</em> opened Stripe and did not finish; that can be
            an abandoned tab, or a bank still sending its verification deposits, so it is worth a
            look before releasing. Nobody who pressed <em>I have sent it</em> on a Venmo or
            Zelle appears here either: that is a claim rather than a payment, so it holds the
            space and waits for one of you to match it instead of releasing it.
          </p>
          <table className="adm-tbl adm-tbl--tight">
            <thead>
              <tr>
                <th scope="col">Maker</th>
                <th scope="col">Was due</th>
                <th scope="col" className="r">Fee</th>
              </tr>
            </thead>
            <tbody>
              {overdue.map((r) => (
                <tr key={r.booking.id}>
                  <td>
                    <span className="adm-nm">{r.vendor.shopName}</span>
                    <span className="adm-sub2">
                      {r.booking.vendorCode} · {r.vendor.email}
                      {/* They opened a payment and it never completed. Could be
                          an abandoned tab, could be a bank transfer stuck in
                          microdeposit verification, which takes one to two
                          business days before the transfer even starts. Worth
                          a look before taking the space back. */}
                      {r.booking.stripeSessionId ? ' · started a payment' : ''}
                    </span>
                  </td>
                  <td><span className="mono">{fmtDateTime(r.booking.paymentDueAt)}</span></td>
                  <td className="r">{usd(r.booking.priceCents + r.booking.addonsCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <form action={forfeitOverdueBookings}>
            <SubmitButton className="adm-btn">
              Release {overdue.length} space{overdue.length === 1 ? '' : 's'}
            </SubmitButton>
          </form>
          <div style={{ height: 26 }} />
        </>
      )}

      {toMatch.length > 0 && (
        <>
          <div className="adm-sec" id="to-match" style={{ scrollMarginTop: '24px' }}>
            <h2>Say they sent it</h2>
            <span className="c">{toMatch.length} to match</span>
          </div>
          <p className="adm-note">
            A Venmo or a Zelle reaches nobody here. It lands as a notification on a phone, so
            this is the one queue a person has to work: open the app the maker named, find the
            MM code in the payment note, then Mark paid on that row. The route is already
            picked from what they told us, so it is one press. Pressing it is what records
            which app the money came by, which is the only way the Venmo and Zelle columns
            above are ever right. Nobody here can be released for missing the deadline.
          </p>
          <table className="adm-tbl adm-tbl--tight">
            <caption className="adm-sr">
              Makers who pressed &ldquo;I have sent it&rdquo; and have not been matched to a
              payment yet, oldest claim first.
            </caption>
            <thead>
              <tr>
                <th scope="col">Maker</th>
                <th scope="col">Says they sent</th>
                <th scope="col" className="r">Fee</th>
                <th scope="col" className="r"><span className="adm-sr">Action</span></th>
              </tr>
            </thead>
            <tbody>
              {toMatch.map((r) => (
                <tr key={r.booking.id}>
                  <td>
                    <span className="adm-nm">{r.vendor.shopName}</span>
                    <span className="adm-sub2">
                      {r.booking.vendorCode} · {r.vendor.email}
                    </span>
                  </td>
                  <td>
                    {/* Which app to open, and the note to read in it. */}
                    <span className="adm-st">
                      {r.booking.saidSentVia === 'zelle' ? 'Zelle' : 'Venmo'}
                    </span>
                    <span className="adm-sub2">
                      {r.booking.saidSentAt ? fmtDateTime(r.booking.saidSentAt) : ''}
                      {' · note reads '}
                      {r.booking.vendorCode}
                    </span>
                  </td>
                  <td className="r">
                    <span className="adm-money">
                      {usd(r.booking.priceCents + r.booking.addonsCents)}
                    </span>
                  </td>
                  <td className="r">
                    <MarkPaid slot="queue" bookingId={r.booking.id}
                      shopName={r.vendor.shopName} said={r.booking.saidSentVia} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ height: 26 }} />
        </>
      )}

      <div className="adm-sec">
        <h2>The roster</h2>
        <span className="c">{needsAction.length} need a person</span>
      </div>

      {rows.length === 0 ? (
        <p className="adm-empty">
          {filtered
            /* Nobody matching a filter is a different fact from an empty
               roster, and telling somebody their roster is empty when it
               holds eighty one makers is how trust in a screen goes. */
            ? <>No {filterWords(track, fee)} makers. {everyone.length} on the roster
              altogether: <Link className="adm-lk" href="/admin/roster">show everyone</Link>.</>
            : <>Nothing here yet. When you accept an application in the review queue, the booking
              lands on this roster with its fee and paperwork status.</>}
        </p>
      ) : (
        <table className="adm-tbl">
          <caption className="adm-sr">
            Accepted makers for {show.name}, rows needing action first.
          </caption>
          <thead>
            <tr>
              <th scope="col">Code</th>
              <th scope="col">Maker</th>
              <th scope="col" className="c-1">Space</th>
              <th scope="col" className="r">Booth fee</th>
              <th scope="col" className="c-2">Fee status</th>
              <th scope="col" className="c-1">Paperwork</th>
              <th scope="col" className="c-2">Their link</th>
              <th scope="col" className="r"><span className="adm-sr">Action</span></th>
            </tr>
          </thead>

          {needsAction.length > 0 && (
            <tbody>
              <tr className="grp">
                <th scope="colgroup" colSpan={COLS}>
                  Needs a person <span className="c">{needsAction.length}</span>
                </th>
              </tr>
              {needsAction.map(row)}
            </tbody>
          )}

          {clear.length > 0 && (
            <tbody>
              <tr className="grp">
                <th scope="colgroup" colSpan={COLS}>
                  Clear for load-in <span className="c">{clear.length}</span>
                </th>
              </tr>
              {clear.map(row)}
            </tbody>
          )}

          {gone.length > 0 && (
            <tbody>
              <tr className="grp">
                <th scope="colgroup" colSpan={COLS}>
                  No longer holding a space <span className="c">{gone.length}</span>
                </th>
              </tr>
              {gone.map(row)}
            </tbody>
          )}
        </table>
      )}

      <div className="adm-foot">
        {/* Hillary asked on payment morning whether "awaiting" meant they had
            paid and it was still processing. It meant the opposite, and a
            person who believes that stops chasing the only rows that need
            it. The word changed; this says all four so nobody has to ask. */}
        <p className="adm-note">
          <strong>The fee column.</strong> <em>Not paid</em> means no money and nothing started:
          these are the ones to chase. <em>Clearing</em> means they paid by bank transfer and
          Stripe is settling it, about four business days, so they have done everything asked and
          should not be chased. <em>Paid</em> means it is in. <em>Released</em> means the space
          went back into the pool and they are not coming.
        </p>
        <p className="adm-note">
          <strong>Blocks load-in</strong> means no seller&rsquo;s permit number and no CDTFA-410-D
          on file. Publication 111 puts the record-keeping duty on the market, not the maker: up to
          $1,000 per undocumented seller who should have held a permit, and the records have to be
          kept four years. It is deliberately <em>not</em> a gate on the application, because the
          duty attaches to renting space, and a maker who isn&rsquo;t accepted never rents any.
        </p>
        <p className="adm-note">
          <strong>Permit numbers are masked.</strong> The last four are enough to match a row
          against a document. Reveal one when you need the whole number.
        </p>
        <p className="adm-note">
          <strong>Mark paid</strong> is for money Stripe never sees: a Venmo, a Zelle, a check.
          It asks which, because that is the only way the route gets recorded for those. A card
          or a bank transfer is confirmed by a verified Stripe webhook and never by a person
          (CLAUDE.md rule 5), and those two write their own route. A fee paid before the route
          was recorded reads <em>Route not recorded</em> rather than being assigned one.
        </p>
        <p className="adm-note">
          <strong>Nothing here knows who opened their link.</strong> No page view and no maker
          sign-in is recorded anywhere in this system, so no row can claim a maker read anything.
          <em> Their link</em> shows two separate facts: the top line is a person here ticking
          that they wrote, and the bottom line is what the maker did, which is only ever a
          Stripe checkout they started, an <em>I have sent it</em> they pressed, or money that
          arrived. A maker with nothing back may never have got the email or may have read it
          and closed the tab, and the screen does not pretend to tell the difference.
        </p>
        <p className="adm-note">
          <strong>Clearing</strong> is a bank transfer Stripe has taken and not yet settled,
          which runs about four business days. Those makers have paid. They are not chased,
          not counted as unpaid, and cannot be released.
        </p>
        <p className="adm-note">
          <strong>Commission is snapshotted per booking</strong> and immutable. Changing the show
          rate later never changes what an accepted maker was promised.
        </p>
      </div>
    </>
  )
}
