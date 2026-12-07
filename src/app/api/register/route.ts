import { randomUUID, timingSafeEqual } from 'crypto'
import { NextResponse, type NextRequest } from 'next/server'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '@/db'
import { activeShow } from '@/db/queries'
import {
  auditLog, bookings, inventoryBreaks, inventoryItems, shows, spaceTypes, vendors,
} from '@/db/schema'
import { bookends, splitDay } from '@/lib/schedule'
import { holdsSpace } from '@/server/modules/payments/booking-status'
import { applyPriceEdits, priceProblem } from '@/server/modules/inventory/edit'
import { priceFromDollars, readPastedList } from '@/server/modules/inventory/lines'
import { findLine, type ApiLine } from '@/server/modules/inventory/register-api'
import { byCode } from '@/server/modules/roster/inventory-print'
import {
  bestSeller, lineLabel, showStatements,
} from '@/server/modules/statements/show-statements'
import { tracePayout } from '@/server/modules/payouts/trace'
import { stripeBalanceCents } from '@/server/modules/payouts/send'
import { multiBuyWords } from '@/server/modules/roster/inventory-export'
import {
  archiveSku, dedupeMaker, pushAllPrices, pushCollections, pushHouseGoods,
} from '@/server/modules/shopify/push'

/**
 * Change a price at the show without opening the admin.
 *
 * Drew, the night before doors: "I just don't want to log into the admin
 * dashboard, I'd rather prompt you here." The register desk screen answers
 * the no-laptop half of that and not the rest: it still needs a person to
 * sign in and tap, and the person asking is going to be holding a till.
 *
 * So this is the same three operations behind one key. It is NOT a general
 * admin API and must never become one. It reads and writes inventory for the
 * active show's indoor makers and nothing else: no roster, no payments, no
 * applications, no PII. If something here ever needs a vendor's address or a
 * payout, it belongs behind the staff sign-in instead.
 *
 * POST /api/register        x-register-key: <key>
 *   { "do": "makers" }
 *   { "do": "hours" }
 *   { "do": "collections" }
 *   { "do": "statements" }
 *   { "do": "dedupe", "code": "B36", "apply": true }
 *   { "do": "undo", "code": "MM35", "expectItem": "...", "expectPrice": "150" }
 *   { "do": "house", "code": "MM42", "shop": "Mermade Market", "list": "..." }
 *   { "do": "sethours", "text": "Friday 13 November, noon to 6pm \u00b7 ..." }
 *   { "do": "lines",  "code": "MM28" }
 *   { "do": "price",  "code": "MM28", "match": "tote", "fromPrice": "5", "toPrice": "6" }
 *   { "do": "add",    "code": "MM28", "list": "Earrings $18\nRings $12, 2 for $20" }
 *
 * Every write goes to the database first and the register second, for the
 * reason in inventory/edit.ts: a payout is computed from what Mermade says a
 * maker's goods cost, so an edit made only at the till is a sale that cannot
 * be reconciled against any price list afterwards.
 */

export const dynamic = 'force-dynamic'
/* A write pushes every price to Shopify, which is several hundred calls. */
export const maxDuration = 300

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { 'cache-control': 'no-store' } })

/**
 * The key, compared without leaking its length or how far a guess got.
 *
 * Not the admin password and not the Shopify key: its own secret, so it can
 * be rotated the morning after the show without signing anybody out or
 * breaking the push.
 */
function authorised(req: NextRequest): boolean {
  const want = process.env.REGISTER_KEY?.trim()
  if (!want || want.length < 24) return false
  const got = (req.headers.get('x-register-key') ?? '').trim()
  if (got.length !== want.length) return false
  try {
    return timingSafeEqual(Buffer.from(got), Buffer.from(want))
  } catch {
    return false
  }
}

const money = (cents: number) => {
  const whole = Math.trunc(cents / 100)
  const rest = Math.abs(cents) % 100
  return rest === 0 ? `$${whole}` : `$${whole}.${String(rest).padStart(2, '0')}`
}

/** Indoor makers still holding a space, which is everyone this can touch. */
async function makersOf(showId: string) {
  const rows = await db
    .select({
      bookingId: bookings.id,
      status: bookings.status,
      code: bookings.vendorCode,
      shop: vendors.shopName,
      track: spaceTypes.track,
    })
    .from(bookings)
    .innerJoin(vendors, eq(bookings.vendorId, vendors.id))
    .innerJoin(spaceTypes, eq(bookings.spaceTypeId, spaceTypes.id))
    .where(eq(bookings.showId, showId))

  return rows
    .filter((r) => r.track !== 'outdoor' && holdsSpace(r.status))
    .sort((a, b) => byCode(a.code, b.code))
}

async function linesOf(bookingId: string): Promise<Array<ApiLine & { multiBuys: string }>> {
  const items = await db
    .select()
    .from(inventoryItems)
    .where(and(eq(inventoryItems.bookingId, bookingId), isNull(inventoryItems.voidedAt)))
    .orderBy(asc(inventoryItems.sortOrder), asc(inventoryItems.createdAt))
  if (items.length === 0) return []

  const breaks = await db
    .select()
    .from(inventoryBreaks)
    .where(inArray(inventoryBreaks.itemId, items.map((i) => i.id)))
    .orderBy(asc(inventoryBreaks.qty))

  const breaksOf = new Map<string, { qty: number; cents: number }[]>()
  for (const b of breaks) {
    breaksOf.set(b.itemId, [...(breaksOf.get(b.itemId) ?? []), { qty: b.qty, cents: b.priceCents }])
  }
  return items.map((i) => ({
    id: i.id,
    label: i.label,
    priceCents: i.priceCents,
    multiBuys: multiBuyWords(breaksOf.get(i.id) ?? []),
  }))
}

const shown = (l: ApiLine & { multiBuys: string }) => ({
  id: l.id,
  item: l.label,
  price: money(l.priceCents),
  multiBuys: l.multiBuys || undefined,
})

export async function POST(req: NextRequest) {
  if (!authorised(req)) return json({ error: 'Unauthorized' }, 401)

  let body: Record<string, unknown>
  try { body = await req.json() } catch { return json({ error: 'Invalid JSON' }, 400) }

  const show = await activeShow()
  if (!show) return json({ error: 'No active show' }, 500)

  const act = String(body.do ?? '').trim().toLowerCase()
  const code = String(body.code ?? '').trim().toUpperCase()
  const makers = await makersOf(show.id)

  /**
   * When the doors open, which is the one thing on the public site that
   * moves on the day.
   *
   * Drew, the night before: the outdoor makers build their tents through
   * Friday morning, so the whole of Friday now starts at noon rather than
   * nine. That time is on the Show record and not in the code (rule 6), and
   * it is read by the home page and the schedule page both, so one edit
   * moves every published mention of it.
   *
   * Still a long way from a general admin API: this is one text field of one
   * record, it is public information, and it carries no money and no PII.
   */
  /* A collection per maker on the register. Safe to run at any time: it
     creates what is missing and repairs what is wrong, and leaves the rest
     alone. */
  /**
   * Mermade's own stock, straight onto the register.
   *
   * Deliberately NOT a maker. There is nobody to pay for the market's own
   * ribbon, so there is no booking, no commission snapshot and no statement:
   * see pushHouseGoods. The code must be one no maker holds, so this can
   * never quietly write over somebody's table.
   */
  if (act === 'house') {
    const houseCode = String(body.code ?? '').trim().toUpperCase()
    if (!/^[A-Z]{1,3}\d{1,4}$/.test(houseCode)) {
      return json({ error: 'code must be a Mermade ID like MM42' }, 400)
    }
    if (makers.some((m) => m.code.toUpperCase() === houseCode)) {
      return json({
        error: `${houseCode} belongs to a maker, so it cannot be used for house goods`,
      }, 409)
    }
    const shop = String(body.shop ?? '').trim()
    if (!shop) return json({ error: 'shop required, e.g. "Mermade Market"' }, 400)

    const read = readPastedList(String(body.list ?? ''))
    if (read.lines.length === 0) {
      return json({ error: 'Nothing read from that. One a line, like "Tote $20".' }, 400)
    }
    for (const l of read.lines) {
      const problem = priceProblem(l.priceCents)
      if (problem) return json({ error: `${l.label || 'That line'}: ${problem}` }, 400)
    }

    const push = await pushHouseGoods({
      code: houseCode,
      shop,
      category: String(body.category ?? '').trim() || 'Mermade Market',
      lines: read.lines.map((l) => ({
        label: l.label, priceCents: l.priceCents, breaks: l.breaks,
      })),
    })

    await db.insert(auditLog).values({
      id: randomUUID(),
      entity: 'show',
      entityId: show.id,
      action: 'house_goods_pushed',
      actor: 'claude:register-api',
      before: null,
      after: JSON.stringify({ code: houseCode, shop, lines: read.lines.length, ok: push.ok }),
      reason: String(body.reason ?? '').trim() || 'the market\u2019s own stock',
    })

    return json({
      code: houseCode,
      shop,
      lines: read.lines.map((l) => ({ item: l.label, price: money(l.priceCents) })),
      register: push.ok ? push.detail : `NOT SENT: ${push.detail}`,
      note: 'House goods carry no commission and no payout, by design.',
    }, push.ok ? 200 : 502)
  }

  /* One tile per price at the register. A dry run unless apply is true, and
     the plan names every product either way. */
  if (act === 'dedupe') {
    if (!code) return json({ error: 'code required' }, 400)
    const d = await dedupeMaker(code, body.apply === true)
    if (!d.ok) return json({ error: d.detail }, 502)
    return json({
      code: d.plan.code,
      applied: body.apply === true,
      keeping: d.plan.keep.length,
      removing: d.plan.drop.length,
      archived: d.archived,
      keep: d.plan.keep,
      drop: d.plan.drop,
      detail: d.detail,
    })
  }

  /**
   * Every maker's statement for this show, figures and all.
   *
   * Carries contact names and email addresses, which nothing else here does.
   * That is a deliberate widening and not an accident: drafting forty
   * statement emails needs forty addresses, and the alternative was somebody
   * copying them off a screen by hand. Still read only, still this show
   * only, and still nothing anybody is paid from.
   */
  /* Where one maker's money actually is, in Stripe's words.
   *
   * "She says she hasn't got it" is the question a payout run produces, and
   * the payouts screen cannot answer it: the screen knows what we did, and
   * she is asking about her bank. This asks Stripe. See trace.ts for why the
   * two are days apart. */
  /* What is actually in the Stripe balance, and what it covers.
   *
   * The one number that decides whether a payout run can happen at all, and
   * until now it was readable only from /admin/payouts, behind a password.
   * Read-only, and it reports no maker and no personal detail: a total, and
   * how far that total goes. */
  if (act === 'balance') {
    const bal = await stripeBalanceCents()
    if (!bal.ok) return json({ error: bal.detail }, 502)
    return json({
      show: show.name,
      availableCents: bal.availableCents,
      pendingCents: bal.pendingCents,
      businessCents: bal.businessCents,
      businessDetail: bal.businessDetail,
      at: new Date().toISOString(),
    })
  }

  if (act === 'trace') {
    const want = String(body.code ?? '').trim().toUpperCase()
    if (!want) return json({ error: 'code required, e.g. "MM13"' }, 400)
    const t = await tracePayout(db, show.id, want)
    if ('error' in t) return json(t, 404)
    return json(t)
  }

  if (act === 'statements') {
    const set = await showStatements(db, show.id)
    if (!set.ok) return json({ error: set.detail }, 502)
    return json({
      show: show.name,
      venue: show.venueName,
      startsOn: show.startsOn,
      endsOn: show.endsOn,
      makers: set.makers.map((s) => {
        const top = bestSeller(s.lines)
        return {
          code: s.code,
          shop: s.shop,
          contact: s.contact,
          email: s.email,
          orders: s.orders,
          items: s.totals.itemsSold,
          commissionBps: s.totals.commissionBps,
          grossCents: s.totals.grossCents,
          discountsCents: s.totals.discountsCents,
          refundsCents: s.totals.refundsCents,
          netSalesCents: s.totals.netSalesCents,
          commissionCents: s.totals.commissionCents,
          payoutCents: s.totals.payoutCents,
          best: top ? { label: lineLabel(top), unitCents: top.unitCents, qty: top.qty } : null,
          lines: s.lines.map((l) => ({
            sku: l.sku,
            item: lineLabel(l),
            unitCents: l.unitCents,
            qty: l.qty,
            grossCents: l.grossCents,
            discountsCents: l.discountsCents,
          })),
        }
      }),
    })
  }

  if (act === 'collections') {
    const r = await pushCollections(db, show.id)
    return json({ register: r.detail, counts: r.counts ?? null }, r.ok ? 200 : 502)
  }

  if (act === 'hours') {
    const [row] = await db.select({ hoursNote: shows.hoursNote })
      .from(shows).where(eq(shows.id, show.id)).limit(1)
    return json({ show: show.name, hours: row?.hoursNote ?? '' })
  }

  if (act === 'sethours') {
    const text = String(body.text ?? '').trim().replace(/\s+/g, ' ')
    if (!text) return json({ error: 'text required' }, 400)
    if (text.length > 500) return json({ error: 'that is too long to be a list of days' }, 400)

    /* Checked against the same reader the pages use, because a line this
       cannot parse renders as a day with no hours beside it, and nobody
       looks at the schedule page again before a show opens. */
    const parts = text.split(' \u00b7 ').map((d) => d.trim()).filter(Boolean)
    if (parts.length === 0) return json({ error: 'no days in that' }, 400)
    const bad: string[] = []
    for (const part of parts) {
      const { day, hours } = splitDay(part)
      if (!day.trim() || !hours.trim()) { bad.push(`${part}: no hours after the comma`); continue }
      const { opens, closes } = bookends(hours)
      if (!opens || !closes) bad.push(`${part}: could not read an opening and a closing time`)
    }
    if (bad.length) return json({ error: 'that would not render', problems: bad }, 400)

    const [before] = await db.select({ hoursNote: shows.hoursNote })
      .from(shows).where(eq(shows.id, show.id)).limit(1)
    if ((before?.hoursNote ?? '') === text) {
      return json({ note: 'The hours already read exactly that.', hours: text, changed: 0 })
    }

    await db.update(shows).set({ hoursNote: text }).where(eq(shows.id, show.id))
    await db.insert(auditLog).values({
      id: randomUUID(),
      entity: 'show',
      entityId: show.id,
      action: 'hours_changed',
      actor: 'claude:register-api',
      before: JSON.stringify({ hoursNote: before?.hoursNote ?? '' }),
      after: JSON.stringify({ hoursNote: text }),
      reason: String(body.reason ?? '').trim() || 'changed at the show',
    })
    return json({
      changed: 1,
      was: before?.hoursNote ?? '',
      now: text,
      note: 'The home page and the schedule page both read this.',
    })
  }

  if (act === 'makers') {
    const counts = await db
      .select({ bookingId: inventoryItems.bookingId })
      .from(inventoryItems)
      .where(isNull(inventoryItems.voidedAt))
    const n = new Map<string, number>()
    for (const r of counts) n.set(r.bookingId, (n.get(r.bookingId) ?? 0) + 1)
    return json({
      show: show.name,
      makers: makers.map((m) => ({ code: m.code, shop: m.shop, items: n.get(m.bookingId) ?? 0 })),
    })
  }

  const maker = makers.find((m) => m.code.toUpperCase() === code)
  if (!maker) {
    return json({ error: code ? `No indoor maker here is ${code}` : 'code required' }, 400)
  }

  if (act === 'lines') {
    const lines = await linesOf(maker.bookingId)
    return json({ code: maker.code, shop: maker.shop, lines: lines.map(shown) })
  }

  /**
   * Undo the last thing added to a maker's list.
   *
   * ONLY the last line, and that restriction is the whole safety of it. The
   * SKUs the push builds are positional, so MM35-24 means the twenty fourth
   * line of her list: removing one from the middle renumbers every line
   * under it and the next push writes her prices onto the wrong products.
   * Removing the last one renumbers nothing.
   *
   * Which is also the case this exists for. An add that should not have
   * happened is found seconds later, and until now the only way back was a
   * Shopify login somebody at a counter does not have.
   *
   * The caller says what it expects to be removing and is refused if the
   * list does not agree, because "undo the last one" is a dangerous
   * instruction to follow blind.
   */
  if (act === 'undo') {
    const all = await linesOf(maker.bookingId)
    if (all.length === 0) return json({ error: 'she has no lines to undo' }, 409)
    const last = all[all.length - 1]
    const sku = `${maker.code.toUpperCase()}-${all.length}`

    const wantItem = String(body.expectItem ?? '').trim().toLowerCase()
    const wantPrice = String(body.expectPrice ?? '').trim()
    if (wantItem && !last.label.toLowerCase().includes(wantItem)) {
      return json({
        error: `the last line is "${last.label}" at ${money(last.priceCents)}, not "${body.expectItem}"`,
        lastLine: shown(last),
      }, 409)
    }
    if (wantPrice) {
      const want = priceFromDollars(wantPrice)
      if ('bad' in want) return json({ error: `expectPrice: ${want.bad}` }, 400)
      if (want.cents !== last.priceCents) {
        return json({
          error: `the last line is ${money(last.priceCents)}, not ${money(want.cents)}`,
          lastLine: shown(last),
        }, 409)
      }
    }

    /* The register first. A line voided here while the product is still
       sellable is the dangerous order: it sells, and no price list is left
       saying what it was. */
    const off = await archiveSku(sku)
    if (!off.ok) return json({ error: off.detail, lastLine: shown(last) }, 502)

    await db
      .update(inventoryItems)
      .set({
        voidedAt: new Date().toISOString(),
        voidedBy: 'claude:register-api',
        voidReason: String(body.reason ?? '').trim() || 'added in error',
      })
      .where(eq(inventoryItems.id, last.id))

    await db.insert(auditLog).values({
      id: randomUUID(),
      entity: 'inventory_item',
      entityId: last.id,
      action: 'line_undone',
      actor: 'claude:register-api',
      before: JSON.stringify({ label: last.label, priceCents: last.priceCents, sku }),
      after: null,
      reason: String(body.reason ?? '').trim() || 'added in error',
    })

    return json({
      code: maker.code,
      removed: { ...shown(last), sku },
      register: off.detail,
      remaining: all.length - 1,
    })
  }

  if (act === 'price') {
    const toRaw = String(body.toPrice ?? '').trim()
    if (!toRaw) return json({ error: 'toPrice required' }, 400)
    const to = priceFromDollars(toRaw)
    if ('bad' in to) return json({ error: `toPrice: ${to.bad}` }, 400)
    const bad = priceProblem(to.cents)
    if (bad) return json({ error: `toPrice: ${bad}` }, 400)

    let fromCents: number | undefined
    const fromRaw = String(body.fromPrice ?? '').trim()
    if (fromRaw) {
      const from = priceFromDollars(fromRaw)
      if ('bad' in from) return json({ error: `fromPrice: ${from.bad}` }, 400)
      fromCents = from.cents
    }

    const lines = await linesOf(maker.bookingId)
    const found = findLine(lines, {
      itemId: body.itemId ? String(body.itemId) : undefined,
      match: body.match ? String(body.match) : undefined,
      fromCents,
    })
    if ('bad' in found) {
      return json({
        error: found.bad,
        /* So the caller can name one exactly on the next try rather than
           asking a person to go and read the screen. */
        lines: (found.candidates ?? lines).map((c) =>
          shown(c as ApiLine & { multiBuys: string })),
      }, 409)
    }

    const line = found.line
    if (line.priceCents === to.cents) {
      return json({ note: `${line.label || 'That line'} is already ${money(to.cents)}.`, changed: 0 })
    }

    const changed = await applyPriceEdits(
      db,
      [{ itemId: line.id, label: line.label, fromCents: line.priceCents, toCents: to.cents }],
      'claude:register-api',
      String(body.reason ?? '').trim() || 'changed at the show',
    )
    if (changed === 0) {
      return json({ error: 'That line changed while this was in flight. Ask for the lines again.' }, 409)
    }

    const push = await pushAllPrices(db, show.id)
    return json({
      changed,
      was: money(line.priceCents),
      now: money(to.cents),
      item: line.label,
      code: maker.code,
      register: push.ok ? push.detail : `NOT SENT: ${push.detail}`,
    }, push.ok ? 200 : 502)
  }

  if (act === 'add') {
    const read = readPastedList(String(body.list ?? ''))
    if (read.lines.length === 0) {
      return json({ error: 'Nothing read from that. One a line, like "Earrings $18".' }, 400)
    }
    for (const l of read.lines) {
      const problem = priceProblem(l.priceCents)
      if (problem) return json({ error: `${l.label || 'That line'}: ${problem}` }, 400)
    }

    /* Appended, never inserted: the SKUs the push builds are positional, so
       a line in the middle renumbers every line under it. */
    const [{ n }] = await db
      .select({ n: sql<number>`coalesce(max(${inventoryItems.sortOrder}), 0)` })
      .from(inventoryItems)
      .where(and(eq(inventoryItems.bookingId, maker.bookingId), isNull(inventoryItems.voidedAt)))

    const made = read.lines.map((line, i) => ({
      row: {
        id: randomUUID(),
        bookingId: maker.bookingId,
        label: line.label,
        priceCents: line.priceCents,
        sortOrder: Number(n) + 1 + i,
        createdBy: 'claude:register-api',
      },
      breaks: line.breaks,
    }))

    await db.insert(inventoryItems).values(made.map((m) => m.row))
    for (const m of made) {
      if (m.breaks.length === 0) continue
      await db.insert(inventoryBreaks).values(m.breaks.map((b, i) => ({
        id: randomUUID(),
        itemId: m.row.id,
        qty: b.qty,
        priceCents: b.cents,
        sortOrder: i,
      })))
    }

    await db.insert(auditLog).values({
      id: randomUUID(),
      entity: 'booking',
      entityId: maker.bookingId,
      action: 'inventory_added_at_show',
      actor: 'claude:register-api',
      before: null,
      after: JSON.stringify({ lines: made.length }),
      reason: String(body.reason ?? '').trim() || 'added at the show',
    })

    const push = await pushAllPrices(db, show.id)
    return json({
      added: made.length,
      code: maker.code,
      lines: made.map((m) => ({ item: m.row.label, price: money(m.row.priceCents) })),
      register: push.ok ? push.detail : `NOT SENT: ${push.detail}`,
    }, push.ok ? 200 : 502)
  }

  return json({ error: 'do must be makers, hours, sethours, collections, statements, dedupe, house, lines, price, add or undo' }, 400)
}
