import { eq } from 'drizzle-orm'
import { randomUUID } from 'crypto'
import type { db as Db } from '@/db'
import { auditLog, payouts, vendors } from '@/db/schema'
import { stripe, paymentsConfigured, isTestMode } from '@/server/modules/payments/config'
import { canBePaid, refreshAccount } from '@/server/modules/payments/connect'
import { payoutIdempotencyKey } from '@/server/modules/statements/math'

type DbHandle = typeof Db

/**
 * Moving the money.
 *
 * One payout at a time, deliberately. A loop that sends forty transfers and
 * dies on the nineteenth is the exact failure this table was built to
 * survive, so the caller loops and each call either moves one maker's money
 * and says so, or moves nothing and says why.
 *
 * On rule 5. The rule says never mark anything paid from a CLIENT callback,
 * and it is why a booking is only ever confirmed by a verified webhook: a
 * browser saying "the payment worked" is not evidence. This is the other
 * direction and a different shape. transfers.create is a server-to-server
 * call that returns the created transfer, and nothing about a browser is
 * involved. Holding forty makers in `sending` until a webhook arrives would
 * invent a limbo state with no upside, so a successful create marks paid and
 * transfer.reversed / transfer.failed move it back out again.
 */

export type SendResult =
  | { ok: true; transferId: string; amountCents: number }
  | { ok: false; detail: string; retryable: boolean }

async function note(
  db: DbHandle, id: string, action: string, actor: string,
  before: unknown, after: unknown, reason: string,
) {
  await db.insert(auditLog).values({
    id: randomUUID(),
    entity: 'payout',
    entityId: id,
    action,
    before: before === undefined ? null : JSON.stringify(before),
    after: after === undefined ? null : JSON.stringify(after),
    actor,
    reason,
  })
}

export async function sendPayout(
  db: DbHandle, actor: string, payoutId: string,
): Promise<SendResult> {
  const s = stripe()
  if (!paymentsConfigured() || !s) {
    return { ok: false, detail: 'Stripe is not configured on this deployment.', retryable: false }
  }

  const [row] = await db.select().from(payouts).where(eq(payouts.id, payoutId))
  if (!row) return { ok: false, detail: 'No such payout.', retryable: false }

  /* Every one of these is also checked by the plan before the screen offers
     a button. They are checked again here because the screen is a cache of
     something that was true a minute ago, and this is the last gate before
     money leaves. */
  if (row.status === 'paid') {
    return { ok: false, detail: 'Already paid.', retryable: false }
  }
  if (row.status === 'sending') {
    return { ok: false, detail: 'Already with Stripe. Wait for it to land.', retryable: false }
  }
  if (row.status === 'void') {
    return { ok: false, detail: 'This payout was voided.', retryable: false }
  }
  if (row.paidVia !== 'stripe') {
    return { ok: false, detail: `This one was paid by ${row.paidVia}.`, retryable: false }
  }
  if (row.payoutCents <= 0) {
    return { ok: false, detail: 'There is nothing to send.', retryable: false }
  }
  if (!row.destinationAccountId) {
    return { ok: false, detail: 'No Stripe account on file for this maker.', retryable: false }
  }

  /* Ask Stripe what it thinks RIGHT NOW rather than trusting our column.
     An account can be restricted between the page loading and the button
     being pressed, and a transfer into a restricted account is a support
     ticket for everybody. */
  await refreshAccount(db, row.destinationAccountId)
  const [v] = await db
    .select({
      stripeAccountId: vendors.stripeAccountId,
      payoutsEnabled: vendors.payoutsEnabled,
      connectRequirements: vendors.connectRequirements,
      connectDisabledReason: vendors.connectDisabledReason,
    })
    .from(vendors)
    .where(eq(vendors.id, row.vendorId))
  if (!v || !canBePaid(v)) {
    return {
      ok: false,
      detail: 'Stripe is not letting money into this account right now.',
      retryable: true,
    }
  }

  /* Claim it before spending it. If the process dies after the transfer is
     created but before we hear back, the row reads `sending` and a person
     investigates, rather than reading `draft` and being sent again by the
     next person who looks at the screen. The idempotency key makes that
     second send a no-op at Stripe either way, which is the real guard. */
  await db.update(payouts)
    .set({ status: 'sending', sentAt: new Date().toISOString(), failureReason: null })
    .where(eq(payouts.id, payoutId))

  const key = payoutIdempotencyKey(row.id, row.version)

  try {
    const transfer = await s.transfers.create(
      {
        amount: row.payoutCents,
        currency: 'usd',
        destination: row.destinationAccountId,
        /* Shows on the maker's own Stripe statement, so it reads as
           something she recognises rather than as an unexplained deposit. */
        description: `Mermade Market payout ${row.vendorCode}`,
        metadata: {
          payout_id: row.id,
          version: String(row.version),
          show_id: row.showId,
          booking_id: row.bookingId,
          vendor_code: row.vendorCode,
        },
      },
      { idempotencyKey: key },
    )

    const now = new Date().toISOString()
    await db.update(payouts)
      .set({ status: 'paid', stripeTransferId: transfer.id, paidAt: now, failureReason: null })
      .where(eq(payouts.id, payoutId))
    await note(db, row.id, 'payout_sent', actor, { status: row.status },
      { status: 'paid', transfer: transfer.id, amount: row.payoutCents },
      `${row.vendorCode} ${isTestMode() ? 'TEST ' : ''}${key}`)

    return { ok: true, transferId: transfer.id, amountCents: row.payoutCents }
  } catch (err: unknown) {
    /* Stripe's own words, trimmed. Never the request body and never the key
       material that produced it (rule 9). */
    const e = err as { code?: string; message?: string; type?: string }
    const detail = (e.message || 'Stripe refused the transfer.').slice(0, 300)

    /* Balance is the one everybody hits first, and "insufficient funds" on
       its own sends people looking at the maker's account instead of ours. */
    const balance = e.code === 'balance_insufficient'
    const retryable = balance || e.type === 'StripeConnectionError' || e.type === 'StripeAPIError'

    await db.update(payouts)
      .set({
        status: 'failed',
        failureReason: balance
          ? 'Not enough in the Mermade Stripe balance to cover this. Top it up and send again.'
          : detail,
      })
      .where(eq(payouts.id, payoutId))
    await note(db, row.id, 'payout_failed', actor, { status: row.status },
      { status: 'failed' }, `${row.vendorCode} ${e.code ?? e.type ?? 'error'}`)

    return {
      ok: false,
      detail: balance
        ? 'Not enough in the Mermade Stripe balance to cover this. Top it up and send again.'
        : detail,
      retryable,
    }
  }
}

/**
 * What Stripe is actually holding, so payout day starts with the one number
 * that decides whether any of this works.
 *
 * Shopify takes the money at the register and pays it to the bank. None of
 * it is in Stripe. Until somebody moves funds across, every transfer here
 * fails with balance_insufficient, and that is a confusing thing to discover
 * one maker at a time.
 */
export async function stripeBalanceCents(): Promise<
  { ok: true; availableCents: number; pendingCents: number; businessCents: number | null; businessDetail: string | null }
  | { ok: false; detail: string }
> {
  const s = stripe()
  if (!s) return { ok: false, detail: 'Stripe is not configured on this deployment.' }
  try {
    const b = await s.balance.retrieve()
    const usdOnly = (xs: { amount: number; currency: string }[]) =>
      xs.filter((x) => x.currency === 'usd').reduce((n, x) => n + x.amount, 0)

    /* The Business account, which is a different pot and a different API.
     *
     * balance.retrieve reads the PAYMENTS balance, the one transfers.create
     * spends from. Mermade's automatic sweep empties that into the Business
     * account within the day, and a top-up from the bank can be pointed at
     * either, so a payments balance of zero says almost nothing on its own:
     * it is equally what you see with no money at all and with thirty
     * thousand sitting one hop away. Reading only that number on payout
     * morning is how somebody concludes the transfer failed when it landed
     * perfectly well.
     *
     * Treasury is not enabled on every account and the call simply fails
     * where it is not, so this is best-effort and reports null rather than
     * failing the whole balance read. */
    let businessCents: number | null = null
    let businessDetail: string | null = null
    try {
      const fas = await s.treasury.financialAccounts.list({ limit: 10 })
      businessCents = fas.data.reduce((n, fa) => {
        const cash = fa.balance?.cash as Record<string, number> | undefined
        return n + (cash?.usd ?? 0)
      }, 0)
      businessDetail = `${fas.data.length} financial account(s)`
    } catch (err: unknown) {
      /* Say WHY rather than swallowing it. "Not readable" is three very
         different problems: Treasury is not on this account, the key lacks
         the permission, or the Business account is a different product
         altogether. Only the first is unfixable, and on payout morning the
         difference decides whether somebody can see their own money. */
      const e = err as { code?: string; type?: string; message?: string }
      businessDetail = [e.type, e.code, e.message?.slice(0, 180)]
        .filter(Boolean).join(' · ') || 'unknown error'
    }

    return {
      ok: true,
      availableCents: usdOnly(b.available),
      pendingCents: usdOnly(b.pending),
      businessCents,
      businessDetail,
    }
  } catch (err: unknown) {
    return { ok: false, detail: (err as Error).message.slice(0, 200) }
  }
}
