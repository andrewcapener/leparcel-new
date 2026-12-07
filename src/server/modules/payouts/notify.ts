import { eq } from 'drizzle-orm'
import type { db as Db } from '@/db'
import { payouts, vendors, shows } from '@/db/schema'
import { mail } from '@/server/modules/email/send'
import { payoutSentHtml, payoutSentText } from '@/server/modules/email/payout-sent'
import { stripe } from '@/server/modules/payments/config'

type DbHandle = typeof Db

/**
 * Tell a maker her money is coming.
 *
 * Called after a transfer succeeds, and deliberately NOT from inside
 * sendPayout. Email is not part of the money path: a Resend outage, a bounced
 * address or a typo in a template must never be able to change what a payout
 * row says, and the one way to guarantee that is for the two never to share
 * a call stack or a transaction. Everything here is wrapped, nothing here
 * throws, and the worst case is a maker who is paid and not told.
 */
export async function notifyPayoutSent(db: DbHandle, payoutId: string): Promise<'sent' | 'logged' | 'failed' | 'skipped'> {
  try {
    const [row] = await db.select().from(payouts).where(eq(payouts.id, payoutId))
    if (!row || row.status !== 'paid') return 'skipped'

    /* Only a Stripe payout. Everything this email explains is about the two
       hops inside Stripe: the money is in your Stripe account, Stripe moves
       it to your bank, here is where to watch it. None of that is true of a
       Venmo, which the maker saw land on her phone before we could have
       written to her. Sending it anyway would tell her to go and look for
       money in an account she does not have. */
    if (row.paidVia !== 'stripe') return 'skipped'

    const [v] = await db
      .select({ email: vendors.email, contact: vendors.contactName, shop: vendors.shopName })
      .from(vendors)
      .where(eq(vendors.id, row.vendorId))
    if (!v?.email) return 'skipped'

    const [show] = await db.select({ name: shows.name }).from(shows).where(eq(shows.id, row.showId))

    /* Has Stripe ever paid this account out to a bank? If not, she is inside
       the first-payout hold and the email has to say 7 to 14 days rather than
       two. Asked of Stripe rather than inferred from our own rows, because
       our rows know what WE sent and this is a fact about her account. */
    let firstPayout = true
    const s = stripe()
    if (s && row.destinationAccountId) {
      try {
        const list = await s.payouts.list({ limit: 1 }, { stripeAccount: row.destinationAccountId })
        firstPayout = list.data.length === 0
      } catch {
        /* Leave it true. Promising two days and taking fourteen is the
           failure that generates the email we are trying to prevent. */
      }
    }

    const p = {
      contact: (v.contact ?? '').trim(),
      shopName: (v.shop ?? row.shop).trim(),
      showName: show?.name ?? 'the show',
      amountCents: row.payoutCents,
      vendorCode: row.vendorCode,
      itemsSold: row.itemsSold,
      firstPayout,
    }

    return await mail(
      v.email,
      `Your ${p.showName} payment is on its way`,
      payoutSentText(p),
      'payout_sent',
      undefined,
      payoutSentHtml(p),
    )
  } catch {
    return 'failed'
  }
}
