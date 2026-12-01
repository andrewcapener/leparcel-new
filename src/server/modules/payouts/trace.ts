import { eq, and, ne } from 'drizzle-orm'
import type { db as Db } from '@/db'
import { payouts } from '@/db/schema'
import { stripe } from '@/server/modules/payments/config'

type DbHandle = typeof Db

/**
 * "She says she hasn't got it."
 *
 * The question every payout run produces, and the one the payouts screen
 * cannot answer, because the screen knows what WE did and the maker is
 * asking about her bank.
 *
 * Money reaches a maker in two hops and they are days apart:
 *
 *   1. transfer  · our platform balance -> her connected account's Stripe
 *                  balance. Instant. This is the hop sendPayout performs and
 *                  the only one the payouts table records.
 *   2. payout    · her Stripe balance -> her bank. On HER schedule, and on a
 *                  brand new account Stripe holds the first one 7 to 14 days
 *                  and will not waive it.
 *
 * So a maker can be correctly, verifiably paid and still see nothing, for a
 * fortnight. Telling her that is easy. Proving it needs this: Stripe's own
 * word on where her money currently sits.
 */

export type Trace = {
  code: string
  shop: string
  status: string
  paidVia: string
  amountCents: number
  transferId: string | null
  /** Stripe's record of the transfer, if there is one. */
  transfer?: {
    exists: boolean
    amountCents: number
    reversedCents: number
    created: string
  }
  /** What is sitting in HER account right now, and when it leaves. */
  account?: {
    id: string
    payoutsEnabled: boolean
    availableCents: number
    pendingCents: number
    /** 'manual', or 'daily'/'weekly'/'monthly' with its delay in days. */
    schedule: string
    /** Her next or most recent bank payout, if Stripe has scheduled one. */
    nextPayout: { amountCents: number; arrivalDate: string; status: string } | null
  }
  /** Plain words for a person to read, or to paste to a maker. */
  verdict: string
}

const iso = (unix: number | null | undefined) =>
  unix ? new Date(unix * 1000).toISOString() : ''

export async function tracePayout(db: DbHandle, showId: string, code: string): Promise<Trace | { error: string }> {
  const [row] = await db
    .select()
    .from(payouts)
    .where(and(eq(payouts.showId, showId), eq(payouts.vendorCode, code), ne(payouts.status, 'void')))

  if (!row) return { error: `No live payout recorded for ${code}.` }

  const out: Trace = {
    code: row.vendorCode,
    shop: row.shop,
    status: row.status,
    paidVia: row.paidVia,
    amountCents: row.payoutCents,
    transferId: row.stripeTransferId,
    verdict: '',
  }

  if (row.paidVia !== 'stripe') {
    out.verdict = `Paid by ${row.paidVia} on ${row.paidAt ?? 'an unrecorded date'}. Nothing to trace at Stripe.`
    return out
  }
  if (!row.stripeTransferId) {
    out.verdict = row.status === 'failed'
      ? `Not paid. ${row.failureReason ?? 'The transfer failed.'}`
      : 'Not sent yet.'
    return out
  }

  const s = stripe()
  if (!s) {
    out.verdict = 'Stripe is not configured here, so the transfer cannot be checked.'
    return out
  }

  try {
    const t = await s.transfers.retrieve(row.stripeTransferId)
    out.transfer = {
      exists: true,
      amountCents: t.amount,
      reversedCents: t.amount_reversed ?? 0,
      created: iso(t.created),
    }

    const acctId = typeof t.destination === 'string' ? t.destination : t.destination?.id
    if (acctId) {
      const [acct, bal, payoutList] = await Promise.all([
        s.accounts.retrieve(acctId),
        s.balance.retrieve({}, { stripeAccount: acctId }),
        s.payouts.list({ limit: 1 }, { stripeAccount: acctId }),
      ])
      const usd = (xs: { amount: number; currency: string }[]) =>
        xs.filter((x) => x.currency === 'usd').reduce((n, x) => n + x.amount, 0)
      const sch = acct.settings?.payouts?.schedule
      const p = payoutList.data[0]

      out.account = {
        id: acctId,
        payoutsEnabled: Boolean(acct.payouts_enabled),
        availableCents: usd(bal.available),
        pendingCents: usd(bal.pending),
        schedule: sch
          ? sch.interval === 'manual'
            ? 'manual'
            : `${sch.interval}, ${sch.delay_days} day delay`
          : 'unknown',
        nextPayout: p
          ? {
              amountCents: p.amount,
              arrivalDate: iso(p.arrival_date),
              status: p.status,
            }
          : null,
      }
    }

    /* The sentence somebody actually needs. */
    if ((out.transfer.reversedCents ?? 0) > 0) {
      out.verdict = 'REVERSED. This transfer was sent and then pulled back. She has not been paid.'
    } else if (out.account && !out.account.payoutsEnabled) {
      out.verdict = 'The money is in her Stripe account, but Stripe is not letting it out to her bank yet. She needs to finish her Stripe setup.'
    } else if (out.account?.nextPayout) {
      const n = out.account.nextPayout
      out.verdict = `Paid. The money is in her Stripe account, and Stripe has a bank payout of ${(n.amountCents / 100).toFixed(2)} ${n.status}, arriving ${n.arrivalDate.slice(0, 10)}.`
    } else if ((out.account?.availableCents ?? 0) + (out.account?.pendingCents ?? 0) > 0) {
      out.verdict = 'Paid. The money is sitting in her Stripe account with no bank payout scheduled yet. On a new account Stripe holds the first one 7 to 14 days and will not waive it.'
    } else {
      out.verdict = 'The transfer exists and nothing is left in her Stripe balance, so it has already gone on to her bank.'
    }
  } catch (err: unknown) {
    out.verdict = `Stripe could not be asked about this transfer: ${(err as Error).message.slice(0, 160)}`
  }

  return out
}
