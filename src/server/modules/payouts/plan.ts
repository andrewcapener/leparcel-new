import { canBePaid, connectState, type ConnectFacts, type ConnectState } from '@/server/modules/payments/connect'
import { payoutBlockers, type StatementTotals } from '@/server/modules/statements/math'

/**
 * Who gets paid, how much, and who cannot be paid yet and why.
 *
 * Pure. Nothing here reads a database, calls Stripe or sends a cent: it takes
 * the statements as they stand, what Stripe last said about each maker's
 * account, and the payouts already on record, and it returns a plan a person
 * can read before anything irreversible happens (CLAUDE.md rule 2).
 *
 * The reason this is separate from the sending is that payout day has two
 * distinct failure modes and they want different answers. Paying the wrong
 * amount is an arithmetic problem and belongs in statements/math.ts, which
 * already owns it. Paying the wrong PERSON, or paying the same person twice,
 * is a bookkeeping problem, and that is what this file is for.
 */

/** What a maker's row already looks like on the payouts table. */
export type ExistingPayout = {
  status: 'draft' | 'sending' | 'paid' | 'failed' | 'void'
  version: number
  payoutCents: number
  paidVia: string
}

export type CandidateInput = {
  code: string
  bookingId: string
  vendorId: string
  shop: string
  totals: StatementTotals
  orders: number
  connect: ConnectFacts
  /** Every payout row this booking already has, in any state. */
  existing: ExistingPayout[]
  /** Their paperwork, from the compliance checklist. */
  complianceClear: boolean
}

/** Where this maker stands today. One of these, never two. */
export type PayoutDisposition =
  /** Ready to send. */
  | 'payable'
  /** Already settled, by Stripe or by hand. Never send again. */
  | 'settled'
  /** Handed to Stripe, waiting on the webhook. Never send again. */
  | 'in_flight'
  /** Something must change before this can go. `blockers` says what. */
  | 'blocked'

export type Candidate = {
  code: string
  bookingId: string
  vendorId: string
  shop: string
  totals: StatementTotals
  orders: number
  connectState: ConnectState
  disposition: PayoutDisposition
  blockers: string[]
  /** The version a new payout for this booking would take. */
  nextVersion: number
}

/**
 * The live row, if there is one.
 *
 * At most one non-void payout may exist per booking and the database enforces
 * it, so this is a find and not a reduce. A booking with only voids has none.
 */
export function livePayout(existing: ExistingPayout[]): ExistingPayout | undefined {
  return existing.find((p) => p.status !== 'void')
}

export function nextVersion(existing: ExistingPayout[]): number {
  return existing.reduce((hi, p) => (p.version > hi ? p.version : hi), 0) + 1
}

/**
 * One maker's standing.
 *
 * Order matters here and is deliberate. An already-settled payout short
 * circuits everything, including a maker whose Stripe account has since gone
 * bad, because "we already paid her" is the answer to every other question
 * that could be asked about her. A failed row does NOT short circuit: a
 * refused transfer is exactly the case where somebody needs to try again.
 */
export function disposition(c: CandidateInput): { disposition: PayoutDisposition; blockers: string[] } {
  const live = livePayout(c.existing)

  if (live?.status === 'paid') {
    return {
      disposition: 'settled',
      blockers: [live.paidVia === 'stripe'
        ? 'Already paid by Stripe transfer.'
        : `Already paid by ${live.paidVia}.`],
    }
  }
  if (live?.status === 'sending') {
    return { disposition: 'in_flight', blockers: ['Handed to Stripe, waiting to hear back.'] }
  }

  /* The arithmetic and compliance gates, which statements/math.ts already
     owns. `status` is passed as 'open' rather than the payout row's status:
     those blockers are about the STATEMENT, and a failed transfer does not
     make a statement unpayable. */
  const blockers = payoutBlockers({
    totals: c.totals,
    payoutsReady: canBePaid(c.connect),
    complianceClear: c.complianceClear,
    status: 'open',
  })

  if (live?.status === 'failed' && live.payoutCents !== c.totals.payoutCents) {
    /* The statement moved after a refused transfer. Worth saying out loud,
       because resending blind would send the new number against a row a
       person approved at the old one. */
    blockers.push('The last attempt failed and the amount has changed since. Check it before resending.')
  }

  return { disposition: blockers.length ? 'blocked' : 'payable', blockers }
}

export function planPayouts(inputs: CandidateInput[]): Candidate[] {
  return inputs.map((c) => {
    const d = disposition(c)
    return {
      code: c.code,
      bookingId: c.bookingId,
      vendorId: c.vendorId,
      shop: c.shop,
      totals: c.totals,
      orders: c.orders,
      connectState: connectState(c.connect),
      disposition: d.disposition,
      blockers: d.blockers,
      nextVersion: nextVersion(c.existing),
    }
  })
}

export type BatchTotals = {
  payableCount: number
  payableCents: number
  settledCount: number
  settledCents: number
  inFlightCount: number
  inFlightCents: number
  blockedCount: number
  blockedCents: number
  /** Everything the show owes, whatever state it is in. */
  owedCount: number
  owedCents: number
}

/**
 * What the screen puts at the top.
 *
 * `owedCents` counts settled payouts too, deliberately. "How much did this
 * show cost us in payouts" and "how much is left to send" are different
 * questions and the second one is useless on its own in February.
 */
export function batchTotals(cs: Candidate[]): BatchTotals {
  const sum = (d: PayoutDisposition) =>
    cs.filter((c) => c.disposition === d)
      .reduce((n, c) => n + c.totals.payoutCents, 0)
  const count = (d: PayoutDisposition) => cs.filter((c) => c.disposition === d).length

  return {
    payableCount: count('payable'),
    payableCents: sum('payable'),
    settledCount: count('settled'),
    settledCents: sum('settled'),
    inFlightCount: count('in_flight'),
    inFlightCents: sum('in_flight'),
    blockedCount: count('blocked'),
    blockedCents: sum('blocked'),
    owedCount: cs.length,
    owedCents: cs.reduce((n, c) => n + c.totals.payoutCents, 0),
  }
}

/**
 * The columns a new payout row takes, straight off the statement.
 *
 * Every figure is copied. Nothing is recomputed later and nothing is derived
 * at read time, which is the entire reason the table exists: in February,
 * when Shopify no longer serves November's orders, this row is the only thing
 * that can still say what we paid and why.
 */
export function snapshotOf(c: {
  showId: string
  bookingId: string
  vendorId: string
  code: string
  shop: string
  totals: StatementTotals
  orders: number
  version: number
}) {
  const t = c.totals
  return {
    showId: c.showId,
    bookingId: c.bookingId,
    vendorId: c.vendorId,
    vendorCode: c.code,
    shop: c.shop,
    version: c.version,
    grossCents: t.grossCents,
    discountsCents: t.discountsCents,
    refundsCents: t.refundsCents,
    netSalesCents: t.netSalesCents,
    commissionBps: t.commissionBps,
    commissionCents: t.commissionCents,
    netCents: t.netCents,
    deductionsCents: t.deductionsCents,
    creditsCents: t.creditsCents,
    payoutCents: t.payoutCents,
    itemsSold: t.itemsSold,
    orders: c.orders,
  }
}
