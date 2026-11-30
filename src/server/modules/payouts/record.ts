import { randomUUID } from 'crypto'
import { and, eq, inArray, ne } from 'drizzle-orm'
import type { db as Db } from '@/db'
import { auditLog, payouts } from '@/db/schema'
import type { StatementTotals } from '@/server/modules/statements/math'
import { snapshotOf } from './plan'

type DbHandle = typeof Db

/**
 * Writing payouts down. No Stripe in this file, on purpose.
 *
 * Creating the record and moving the money are two steps and they fail in
 * different ways, so they are two modules. A row exists before anything is
 * sent, which is what makes the send idempotent: the id in the idempotency
 * key has to be stable across a retry, and it cannot be stable if it is
 * minted by the same call that spends the money (rule 4).
 *
 * Every function here audit-logs (rule 3) and nothing here deletes.
 */

async function note(
  db: DbHandle, payoutId: string, action: string, actor: string,
  before: unknown, after: unknown, reason: string,
) {
  await db.insert(auditLog).values({
    id: randomUUID(),
    entity: 'payout',
    entityId: payoutId,
    action,
    before: before === undefined ? null : JSON.stringify(before),
    after: after === undefined ? null : JSON.stringify(after),
    actor,
    reason,
  })
}

export type DraftInput = {
  showId: string
  bookingId: string
  vendorId: string
  code: string
  shop: string
  totals: StatementTotals
  orders: number
  destinationAccountId: string | null
}

/**
 * Freeze a statement into a draft payout.
 *
 * One transaction for the whole batch. Half a payout run is worse than none:
 * a person who sees twelve rows appear has no way to know the other
 * twenty-eight were lost, and would send the rest by hand on top.
 *
 * Bookings that already have a live payout are skipped rather than failing
 * the batch. Pressing the button twice is a thing people do, and the second
 * press should be a no-op with a count, not an error page.
 */
export async function draftPayouts(
  db: DbHandle, actor: string, inputs: DraftInput[],
): Promise<{ created: number; skipped: string[] }> {
  if (inputs.length === 0) return { created: 0, skipped: [] }

  return db.transaction(async (tx) => {
    const ids = inputs.map((i) => i.bookingId)
    const live = await tx
      .select({ bookingId: payouts.bookingId })
      .from(payouts)
      .where(and(inArray(payouts.bookingId, ids), ne(payouts.status, 'void')))
    const taken = new Set(live.map((r) => r.bookingId))

    const all = await tx
      .select({ bookingId: payouts.bookingId, version: payouts.version })
      .from(payouts)
      .where(inArray(payouts.bookingId, ids))
    const highest = new Map<string, number>()
    for (const r of all) {
      highest.set(r.bookingId, Math.max(highest.get(r.bookingId) ?? 0, r.version))
    }

    const skipped: string[] = []
    let created = 0

    for (const i of inputs) {
      if (taken.has(i.bookingId)) { skipped.push(i.code); continue }

      const id = randomUUID()
      const row = {
        id,
        ...snapshotOf({ ...i, version: (highest.get(i.bookingId) ?? 0) + 1 }),
        status: 'draft' as const,
        paidVia: 'stripe' as const,
        destinationAccountId: i.destinationAccountId,
        actor,
      }
      await tx.insert(payouts).values(row)
      await note(tx as unknown as DbHandle, id, 'payout_drafted', actor,
        undefined, row, `${i.code} ${i.totals.payoutCents}`)
      created++
    }

    return { created, skipped }
  })
}

/**
 * Money somebody sent with their phone.
 *
 * Two makers never finished Connect and were paid by Venmo on the 30th, and
 * three more went out by hand before this screen existed. Those are real
 * payouts. Leaving them off the table would make the show's totals wrong by
 * exactly the amount that was actually paid, and would leave the next payout
 * run thinking they were still owed.
 *
 * `reference` is whatever identifies it on the other rail: a Venmo note, a
 * cheque number. Never a card number, an account number or anything else
 * that should not be sitting in a text column (rule 9).
 */
export async function recordManualPayout(
  db: DbHandle, actor: string,
  i: DraftInput & { paidVia: 'venmo' | 'zelle' | 'check' | 'other'; reference: string },
): Promise<{ ok: true; id: string } | { ok: false; detail: string }> {
  return db.transaction(async (tx) => {
    const [live] = await tx
      .select({ id: payouts.id, status: payouts.status, paidVia: payouts.paidVia })
      .from(payouts)
      .where(and(eq(payouts.bookingId, i.bookingId), ne(payouts.status, 'void')))

    /* Money that has moved, or is moving, is never overwritten by somebody
       typing into a form. Those two need a reversal at Stripe first. */
    if (live && (live.status === 'paid' || live.status === 'sending')) {
      return {
        ok: false as const,
        detail: live.status === 'paid'
          ? `${i.code} is already recorded as paid by ${live.paidVia}. Void that first if it was wrong.`
          : `${i.code} is with Stripe right now. Wait for it to land before recording anything by hand.`,
      }
    }

    /* A draft or a failed attempt is not money. Recording a Venmo over the
       top of one supersedes it automatically rather than making somebody
       find the void button first.

       This is the ordinary case and not an edge one. Drew paid three makers
       by Venmo before this screen existed, and the natural first move on the
       screen is to press the button that drafts everybody. That would put a
       draft on all three and then refuse the very records that make the
       totals true. Superseding is safe because nothing has been sent: the
       void is audit-logged and the draft is still there to read. */
    if (live) {
      await tx.update(payouts)
        .set({ status: 'void', voidedAt: new Date().toISOString() })
        .where(eq(payouts.id, live.id))
      await note(tx as unknown as DbHandle, live.id, 'payout_voided', actor,
        { status: live.status }, { status: 'void' },
        `superseded by a ${i.paidVia} payment recorded by hand`)
    }

    const prior = await tx
      .select({ version: payouts.version })
      .from(payouts)
      .where(eq(payouts.bookingId, i.bookingId))
    const version = prior.reduce((hi, r) => Math.max(hi, r.version), 0) + 1

    const id = randomUUID()
    const now = new Date().toISOString()
    const row = {
      id,
      ...snapshotOf({ ...i, version }),
      status: 'paid' as const,
      paidVia: i.paidVia,
      destinationAccountId: null,
      note: i.reference,
      actor,
      supersededBy: null,
      sentAt: now,
      paidAt: now,
    }
    await tx.insert(payouts).values(row)
    await note(tx as unknown as DbHandle, id, 'payout_recorded_manually', actor,
      undefined, row, `${i.code} paid by ${i.paidVia}`)
    return { ok: true as const, id }
  })
}

/**
 * Void a payout, and say why.
 *
 * Never a delete and never an edit (rule 3). A wrong amount becomes a void
 * plus a fresh version, so the history reads as what happened. Refuses a row
 * Stripe has already paid, because voiding that would make the table claim
 * money did not leave when it did: that case needs a reversal at Stripe
 * first, and then this.
 */
export async function voidPayout(
  db: DbHandle, actor: string, payoutId: string, reason: string,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  if (!reason.trim()) return { ok: false, detail: 'A void needs a reason.' }

  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(payouts).where(eq(payouts.id, payoutId))
    if (!row) return { ok: false as const, detail: 'No such payout.' }
    if (row.status === 'void') return { ok: false as const, detail: 'Already void.' }
    if (row.status === 'paid' && row.paidVia === 'stripe') {
      return {
        ok: false as const,
        detail: 'Stripe has already sent this one. Reverse the transfer at Stripe first, then void it here.',
      }
    }
    if (row.status === 'sending') {
      return {
        ok: false as const,
        detail: 'This is with Stripe right now. Wait for it to land or fail before voiding it.',
      }
    }

    await tx.update(payouts)
      .set({ status: 'void', voidedAt: new Date().toISOString() })
      .where(eq(payouts.id, payoutId))
    await note(tx as unknown as DbHandle, payoutId, 'payout_voided', actor,
      row, { ...row, status: 'void' }, reason)
    return { ok: true as const }
  })
}

/** Every payout on a show, newest version first, for the screen and for the
 *  plan's `existing` list. */
export async function payoutsForShow(db: DbHandle, showId: string) {
  return db.select().from(payouts).where(eq(payouts.showId, showId))
}
