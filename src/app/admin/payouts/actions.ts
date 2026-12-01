'use server'

import { revalidatePath } from 'next/cache'
import { cookies } from 'next/headers'
import { db } from '@/db'
import { adminShow } from '@/db/queries'
import { ADMIN_COOKIE, staffForSession } from '@/lib/adminAuth'
import { draftPayouts, recordManualPayout, voidPayout } from '@/server/modules/payouts/record'
import { sendPayout } from '@/server/modules/payouts/send'
import { notifyPayoutSent } from '@/server/modules/payouts/notify'
import { payoutBoard } from './read'

/**
 * The buttons on /admin/payouts.
 *
 * Every one of these moves or records real money, so every one of them
 * names who pressed it (rule 3) and none of them trusts a number that came
 * up from the browser. The form posts an id; the amount is read from the
 * frozen row on the server.
 */

async function who(): Promise<string> {
  try {
    const jar = await cookies()
    const staff = await staffForSession(jar.get(ADMIN_COOKIE)?.value)
    return staff?.name ?? 'admin'
  } catch {
    return 'admin'
  }
}

const refresh = () => revalidatePath('/admin/payouts')

/** Freeze today's statements into draft payouts. Sends nothing. */
export async function draftAll(): Promise<void> {
  const show = await adminShow()
  if (!show) return
  const board = await payoutBoard(show.id)
  if (!board.ok) return

  const actor = await who()
  await draftPayouts(db, actor, board.candidates
    .filter((c) => c.disposition === 'payable')
    .map((c) => ({
      showId: show.id,
      bookingId: c.bookingId,
      vendorId: c.vendorId,
      code: c.code,
      shop: c.shop,
      totals: c.totals,
      orders: c.orders,
      destinationAccountId: board.accountOf.get(c.bookingId) ?? null,
    })))
  refresh()
}

/** Send one. Deliberately one: see the note at the top of send.ts. */
export async function sendOne(fd: FormData): Promise<void> {
  const id = String(fd.get('payoutId') ?? '').trim()
  if (!id) return
  const result = await sendPayout(db, await who(), id)
  /* Only after the money has actually moved, and never in a way that can
     affect whether it did. See notify.ts. */
  if (result.ok) await notifyPayoutSent(db, id)
  refresh()
}

/** Record money that went out some other way. */
export async function recordManual(fd: FormData): Promise<void> {
  const code = String(fd.get('code') ?? '').trim().toUpperCase()
  const via = String(fd.get('paidVia') ?? '').trim()
  const reference = String(fd.get('reference') ?? '').trim().slice(0, 200)
  const rails = ['venmo', 'zelle', 'check', 'other'] as const
  if (!code || !rails.includes(via as (typeof rails)[number])) return

  const show = await adminShow()
  if (!show) return
  const board = await payoutBoard(show.id)
  if (!board.ok) return
  const c = board.candidates.find((x) => x.code.toUpperCase() === code)
  if (!c) return

  await recordManualPayout(db, await who(), {
    showId: show.id,
    bookingId: c.bookingId,
    vendorId: c.vendorId,
    code: c.code,
    shop: c.shop,
    totals: c.totals,
    orders: c.orders,
    destinationAccountId: null,
    paidVia: via as 'venmo' | 'zelle' | 'check' | 'other',
    reference,
  })
  refresh()
}

/**
 * Send the "your payment is on its way" note for a payout already made.
 *
 * Four makers were paid by Stripe on the 30th, the day before the email
 * existed, and one of them wrote in to say she had seen nothing. They are
 * owed the same note everybody after them gets automatically.
 *
 * Also the button for a note that bounced, or that somebody deleted. Safe
 * to press twice: it sends another copy and writes another outbox row, and
 * it cannot touch the payout.
 */
export async function notifyOne(fd: FormData): Promise<void> {
  const id = String(fd.get('payoutId') ?? '').trim()
  if (!id) return
  await notifyPayoutSent(db, id)
  refresh()
}

export async function voidOne(fd: FormData): Promise<void> {
  const id = String(fd.get('payoutId') ?? '').trim()
  const reason = String(fd.get('reason') ?? '').trim().slice(0, 300)
  if (!id || !reason) return
  await voidPayout(db, await who(), id, reason)
  refresh()
}
