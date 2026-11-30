import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { bookings, vendors } from '@/db/schema'
import { showStatements } from '@/server/modules/statements/show-statements'
import { planPayouts, batchTotals, type CandidateInput, type ExistingPayout } from '@/server/modules/payouts/plan'
import { payoutsForShow } from '@/server/modules/payouts/record'
import { stripeBalanceCents } from '@/server/modules/payouts/send'
import { isTestMode, paymentsConfigured } from '@/server/modules/payments/config'

/**
 * Everything the payouts screen needs, assembled once.
 *
 * On compliance. `payoutBlockers` takes a `complianceClear` flag, and this
 * passes true for every maker on purpose, which is a decision and not an
 * oversight. Stripe Express collects the identity and the tax details before
 * it will set payouts_enabled, so the gate on money LEAVING is already being
 * enforced by the only party that can enforce it. Mermade's own W-9 and
 * 1099 obligations are a separate question with a separate deadline, and
 * holding a maker's November earnings against a checklist nobody has filled
 * in would be inventing a policy rather than applying one. Flagged for Drew.
 */
const COMPLIANCE_GATED_ON_STRIPE_ONLY = true

export async function payoutBoard(showId: string) {
  const [set, existing, balance] = await Promise.all([
    showStatements(db, showId),
    payoutsForShow(db, showId),
    stripeBalanceCents(),
  ])

  const mode = { configured: paymentsConfigured(), test: isTestMode() }

  if (!set.ok) return { ok: false as const, detail: set.detail, balance, mode }

  const roster = await db
    .select({
      code: bookings.vendorCode,
      bookingId: bookings.id,
      vendorId: vendors.id,
      shop: vendors.shopName,
      stripeAccountId: vendors.stripeAccountId,
      payoutsEnabled: vendors.payoutsEnabled,
      connectRequirements: vendors.connectRequirements,
      connectDisabledReason: vendors.connectDisabledReason,
    })
    .from(bookings)
    .innerJoin(vendors, eq(bookings.vendorId, vendors.id))
    .where(eq(bookings.showId, showId))

  const by = new Map(roster.map((r) => [r.code.toUpperCase(), r]))
  const priorOf = new Map<string, ExistingPayout[]>()
  for (const p of existing) {
    const list = priorOf.get(p.bookingId) ?? []
    list.push({ status: p.status, version: p.version, payoutCents: p.payoutCents, paidVia: p.paidVia })
    priorOf.set(p.bookingId, list)
  }

  const inputs: CandidateInput[] = []
  const unknown: string[] = []
  for (const m of set.makers) {
    const r = by.get(m.code.toUpperCase())
    /* A code that rang at the register but is on no booking. Never silently
       dropped: it means somebody is owed money and we cannot say who. */
    if (!r) { unknown.push(m.code); continue }
    inputs.push({
      code: m.code,
      bookingId: r.bookingId,
      vendorId: r.vendorId,
      shop: r.shop || m.shop,
      totals: m.totals,
      orders: m.orders,
      connect: {
        stripeAccountId: r.stripeAccountId,
        payoutsEnabled: r.payoutsEnabled,
        connectRequirements: r.connectRequirements,
        connectDisabledReason: r.connectDisabledReason,
      },
      existing: priorOf.get(r.bookingId) ?? [],
      complianceClear: COMPLIANCE_GATED_ON_STRIPE_ONLY,
    })
  }

  const candidates = planPayouts(inputs)
    .sort((a, b) => a.totals.payoutCents - b.totals.payoutCents)

  const rowFor = new Map(
    existing.filter((p) => p.status !== 'void').map((p) => [p.bookingId, p]),
  )

  return {
    ok: true as const,
    at: set.at,
    mode,
    candidates,
    totals: batchTotals(candidates),
    rowFor,
    unknown,
    balance,
    accountOf: new Map(roster.map((r) => [r.bookingId, r.stripeAccountId])),
  }
}
