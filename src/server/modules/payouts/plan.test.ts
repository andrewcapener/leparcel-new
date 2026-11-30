import {
  planPayouts, disposition, livePayout, nextVersion, batchTotals, snapshotOf,
  type CandidateInput, type ExistingPayout,
} from './plan'
import { statementTotals } from '@/server/modules/statements/math'
import type { ConnectFacts } from '@/server/modules/payments/connect'

let failures = 0
const check = (n: string, ok: boolean, d = '') => {
  if (!ok) { failures++; console.error(`FAIL: ${n} ${d}`) }
}

const ready: ConnectFacts = {
  stripeAccountId: 'acct_1', payoutsEnabled: true,
  connectRequirements: '[]', connectDisabledReason: null,
}
const notReady: ConnectFacts = {
  stripeAccountId: null, payoutsEnabled: false,
  connectRequirements: '[]', connectDisabledReason: null,
}

const totals = (gross: number, over: Record<string, unknown> = {}) =>
  statementTotals({
    grossCents: gross, discountsCents: 0, refundsCents: 0,
    commissionBps: 2000, adjustments: [], itemsSold: 1, ...over,
  })

const candidate = (over: Partial<CandidateInput> = {}): CandidateInput => ({
  code: 'MM5', bookingId: 'b1', vendorId: 'v1', shop: 'ocloveletters',
  totals: totals(205_00), orders: 21, connect: ready,
  existing: [], complianceClear: true, ...over,
})

/* ── the thing that must never happen ───────────────────────────────────
   Paying somebody twice. Every already-settled shape has to come back as
   settled, whatever else is true about them. */

const settledBy = (paidVia: string): ExistingPayout[] =>
  [{ status: 'paid', version: 1, payoutCents: 164_00, paidVia }]

for (const via of ['stripe', 'venmo', 'zelle', 'check', 'other']) {
  check(`a maker already paid by ${via} is settled`,
    disposition(candidate({ existing: settledBy(via) })).disposition === 'settled')
}

check('a settled maker is still settled when Stripe has since gone bad',
  disposition(candidate({ existing: settledBy('stripe'), connect: notReady }))
    .disposition === 'settled')

check('a settled maker is still settled with unfinished paperwork',
  disposition(candidate({ existing: settledBy('venmo'), complianceClear: false }))
    .disposition === 'settled')

check('the reason names the rail it went out on',
  disposition(candidate({ existing: settledBy('venmo') })).blockers[0]?.includes('venmo') === true)

check('a transfer in flight is never sent again',
  disposition(candidate({
    existing: [{ status: 'sending', version: 1, payoutCents: 164_00, paidVia: 'stripe' }],
  })).disposition === 'in_flight')

/* A void is not a payment. A maker whose only rows are voids is owed the
   money exactly as if nothing had ever been attempted. */
check('a voided payout does not count as paid',
  disposition(candidate({
    existing: [{ status: 'void', version: 1, payoutCents: 164_00, paidVia: 'stripe' }],
  })).disposition === 'payable')

/* ── a refusal is the one case somebody must be able to retry ─────────── */
check('a failed transfer is payable again',
  disposition(candidate({
    existing: [{ status: 'failed', version: 1, payoutCents: 164_00, paidVia: 'stripe' }],
  })).disposition === 'payable')

check('a failed transfer whose amount has since moved is flagged, not sent',
  disposition(candidate({
    existing: [{ status: 'failed', version: 1, payoutCents: 999_00, paidVia: 'stripe' }],
  })).blockers.some((b) => b.includes('amount has changed')))

/* ── Stripe's verdict and nothing else ──────────────────────────────── */
check('no Stripe account means blocked',
  disposition(candidate({ connect: notReady })).disposition === 'blocked')

check('an account Stripe has not enabled is blocked even though it exists',
  disposition(candidate({
    connect: { ...ready, payoutsEnabled: false },
  })).disposition === 'blocked')

check('uncleared paperwork blocks',
  disposition(candidate({ complianceClear: false })).disposition === 'blocked')

check('nothing to send is blocked',
  disposition(candidate({ totals: totals(0) })).disposition === 'blocked')

check('a maker who owes us is blocked rather than sent a negative transfer',
  disposition(candidate({
    totals: totals(10_00, { adjustments: [{ code: 'x', description: 'x', amountCents: -50_00 }] }),
  })).disposition === 'blocked')

check('every blocker says something a person can act on',
  disposition(candidate({ connect: notReady })).blockers.every((b) => b.length > 10))

/* ── versions ───────────────────────────────────────────────────────── */
check('a booking with no history starts at version 1', nextVersion([]) === 1)
check('a retry takes the next version',
  nextVersion([{ status: 'void', version: 1, payoutCents: 1, paidVia: 'stripe' }]) === 2)
check('versions count the highest, not the length',
  nextVersion([
    { status: 'void', version: 3, payoutCents: 1, paidVia: 'stripe' },
    { status: 'void', version: 1, payoutCents: 1, paidVia: 'stripe' },
  ]) === 4)
check('only the non-void row is live',
  livePayout([
    { status: 'void', version: 1, payoutCents: 1, paidVia: 'stripe' },
    { status: 'paid', version: 2, payoutCents: 2, paidVia: 'stripe' },
  ])?.version === 2)
check('all voids means nothing is live',
  livePayout([{ status: 'void', version: 1, payoutCents: 1, paidVia: 'stripe' }]) === undefined)

/* ── the totals on the screen ───────────────────────────────────────── */
const plan = planPayouts([
  candidate({ code: 'MM5', bookingId: 'b1', totals: totals(205_00) }),
  candidate({ code: 'MM24', bookingId: 'b2', totals: totals(240_00) }),
  candidate({ code: 'MM15', bookingId: 'b3', totals: totals(115_00), existing: settledBy('venmo') }),
  candidate({ code: 'MM9', bookingId: 'b4', totals: totals(500_00), connect: notReady }),
])
const b = batchTotals(plan)

check('payable counts only what can go today', b.payableCount === 2)
check('payable money is the two that can go', b.payableCents === 164_00 + 192_00)
check('settled is counted separately', b.settledCount === 1 && b.settledCents === 92_00)
check('blocked is counted separately', b.blockedCount === 1 && b.blockedCents === 400_00)
check('owed is everything, settled included', b.owedCount === 4)
check('the four buckets account for every cent',
  b.payableCents + b.settledCents + b.inFlightCents + b.blockedCents === b.owedCents)
check('the four buckets account for every maker',
  b.payableCount + b.settledCount + b.inFlightCount + b.blockedCount === b.owedCount)

/* ── the snapshot is a copy, not a view ─────────────────────────────── */
const t = totals(2741_00, { itemsSold: 63 })
const snap = snapshotOf({
  showId: 's1', bookingId: 'b1', vendorId: 'v1', code: 'MM29',
  shop: 'Musea Jewelry', totals: t, orders: 58, version: 1,
})
check('the snapshot carries the gross', snap.grossCents === 2741_00)
check('the snapshot carries the commission', snap.commissionCents === 548_20)
check('the snapshot carries the payout', snap.payoutCents === 2192_80)
check('the snapshot still adds up', snap.commissionCents + snap.netCents === snap.netSalesCents)
check('the snapshot carries the booking-time rate, not a live one',
  snap.commissionBps === 2000)
check('the snapshot records who it was for', snap.vendorCode === 'MM29')

/* The whole reason the table exists: the snapshot must not move when the
   statement does. Recompute the statement with a refund and check the row
   taken earlier is untouched. */
const later = totals(2741_00, { refundsCents: 100_00, itemsSold: 63 })
check('a later refund does not reach back into a taken snapshot',
  snap.payoutCents === 2192_80 && later.payoutCents !== snap.payoutCents)

if (failures > 0) { console.error(`\n${failures} check(s) failed.`); process.exit(1) }
console.log('payouts: nobody is paid twice, nobody is paid blind, and a snapshot never moves')
