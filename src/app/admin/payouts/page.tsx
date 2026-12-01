import { adminShow } from '@/db/queries'
import { usd } from '@/lib/money'
import { PageHead } from '../ui'
import { ShowScope } from '../ShowScope'
import { payoutBoard } from './read'
import { draftAll, sendOne, voidOne, recordManual, notifyOne } from './actions'
import { SubmitButton } from '../Pending'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

/**
 * Payout day.
 *
 * The statements screen is a reading room and pays nobody. This one moves
 * money, so it is built around the two questions that decide whether that is
 * safe: is there enough in the Stripe balance, and has this maker already
 * been paid.
 *
 * The balance sits at the top because it is the thing everybody forgets.
 * Shopify takes the money at the register and settles it to the bank; none
 * of it is in Stripe. Until somebody moves funds across, every transfer
 * fails with the same error, and discovering that one maker at a time is a
 * miserable way to spend an afternoon.
 */

const css = `
.po { max-width: 1100px }
.po table { width: 100%; border-collapse: collapse; font-size: var(--t-s); margin-top: 18px }
.po th { text-align: left; font-family: var(--font-c); font-weight: 600;
  text-transform: uppercase; font-size: var(--t-cap-s); letter-spacing: .09em;
  color: var(--ad-ink-3); border-bottom: 1px solid var(--ad-line-2); padding: 0 10px 6px 0 }
.po td { padding: 8px 10px 8px 0; border-bottom: 1px solid var(--ad-line); vertical-align: baseline }
.po td.m, .po th.m { text-align: right; padding-right: 18px;
  font-variant-numeric: tabular-nums; white-space: nowrap }
/* Only the last column hugs the edge. Without this the payout ran straight
   into the state beside it and the header read PAYOUTSTATE, which on a page
   whose whole job is money is not a cosmetic problem. */
.po td.m:last-child, .po th.m:last-child { padding-right: 0 }
.po .code { font-family: var(--font-m); white-space: nowrap }
.po .soft { color: var(--ad-ink-3) }
.po .warn { color: var(--ad-warn) }
.po .pill { font-size: var(--t-cap-s); text-transform: uppercase; letter-spacing: .07em;
  border: 1px solid var(--ad-line-2); border-radius: 2px; padding: 1px 6px; white-space: nowrap }
.po .pill.ok { border-color: var(--ad-ink); color: var(--ad-ink) }
.po .pill.no { border-color: var(--ad-warn); color: var(--ad-warn) }
.po .bal { border: 1px solid var(--ad-line-2); padding: 14px 16px; margin: 18px 0;
  display: flex; gap: 28px; flex-wrap: wrap; align-items: baseline }
.po .bal b { font-size: 20px; font-variant-numeric: tabular-nums }
.po .bal.short { border-color: var(--ad-warn) }
.po form.inline { display: inline }
.po .mini { font-size: var(--t-cap-s); color: var(--ad-ink-3); max-width: 46ch; display: block }
.po .man { margin-top: 30px; border-top: 1px solid var(--ad-line); padding-top: 18px }
.po .banner { border: 1.5px solid var(--ad-warn); color: var(--ad-warn);
  padding: 12px 14px; margin: 16px 0; font-size: var(--t-s) }
.po .man label { display: inline-flex; flex-direction: column; gap: 4px; margin-right: 12px;
  font-size: var(--t-s) }
`

export default async function PayoutsPage(
  { searchParams }: { searchParams: Promise<{ show?: string }> },
) {
  const { show: slug } = await searchParams
  const show = await adminShow(slug)
  if (!show) return <p>No show.</p>

  const board = await payoutBoard(show.id)

  return (
    <div className="po">
      <style>{css}</style>
      <PageHead title="Payouts" sub={`${show.name} · what we owe and what has gone`} />
      <ShowScope here="/admin/payouts" current={show.slug} />

      {/* The loudest thing on the page when it is true.
          A test key spends nothing, confirms nothing and looks exactly like
          success: forty rows go green and not one maker is paid. config.ts
          has said since it was written that this belongs on the page rather
          than in an env var, and this screen is the one place it decides
          whether real money moved. */}
      {!board.mode.configured && (
        <p className="banner no">
          Stripe is not configured on this deployment. Nothing here can send money.
        </p>
      )}
      {board.mode.configured && board.mode.test && (
        <p className="banner no">
          <strong>TEST MODE.</strong> This deployment is using a Stripe test key.
          Anything you send here moves no real money and pays nobody, however
          convincingly the rows turn green. Do not run payouts from this page
          until it says live.
        </p>
      )}

      {!board.ok ? (
        <p className="warn">Could not read the statements: {board.detail}</p>
      ) : (
        <>
          {/* The number that decides whether today works at all. */}
          {board.balance.ok ? (
            <div className={`bal${board.balance.availableCents < board.totals.payableCents ? ' short' : ''}`}>
              <span>
                <span className="soft">In Stripe, available now</span><br />
                <b>{usd(board.balance.availableCents)}</b>
              </span>
              <span>
                <span className="soft">Still settling at Stripe</span><br />
                <b>{usd(board.balance.pendingCents)}</b>
              </span>
              <span>
                <span className="soft">Ready to send today</span><br />
                <b>{usd(board.totals.payableCents)}</b> <span className="soft">to {board.totals.payableCount}</span>
              </span>
              {board.balance.availableCents < board.totals.payableCents && (
                <span className="warn mini">
                  Short by {usd(board.totals.payableCents - board.balance.availableCents)}.
                  Register takings settle through Shopify to the bank, not into Stripe, so
                  the balance has to be topped up before these will go.
                </span>
              )}
            </div>
          ) : (
            <p className="warn">Could not read the Stripe balance: {board.balance.detail}</p>
          )}

          <p className="soft">
            Owed in total {usd(board.totals.owedCents)} across {board.totals.owedCount} makers.
            Already settled {usd(board.totals.settledCents)} to {board.totals.settledCount}.
            Blocked {usd(board.totals.blockedCents)} across {board.totals.blockedCount}.
            {board.totals.inFlightCount > 0 && ` With Stripe right now, ${board.totals.inFlightCount}.`}
          </p>

          {board.unknown.length > 0 && (
            <p className="warn">
              Rang at the register but on no booking, so there is nobody to pay:{' '}
              {board.unknown.join(', ')}. Fix these before you finish the run.
            </p>
          )}

          <form action={draftAll}>
            <SubmitButton className="adm-btn">
              Freeze {board.totals.payableCount} statements into drafts
            </SubmitButton>
            <span className="mini">
              Copies today&apos;s figures onto a payout record each. Sends nothing. Do this
              first: a draft is what makes a send repeatable without paying twice.
            </span>
          </form>

          <table>
            <thead>
              <tr>
                <th>Code</th><th>Shop</th><th>Stripe</th>
                <th className="m">Gross</th><th className="m">Commission</th><th className="m">Payout</th>
                <th>State</th><th />
              </tr>
            </thead>
            <tbody>
              {board.candidates.map((c) => {
                const row = board.rowFor.get(c.bookingId)
                return (
                  <tr key={c.bookingId}>
                    <td className="code">{c.code}</td>
                    <td>{c.shop}</td>
                    <td>
                      <span className={`pill ${c.connectState === 'ready' ? 'ok' : 'no'}`}>
                        {c.connectState.replace('_', ' ')}
                      </span>
                    </td>
                    <td className="m">{usd(c.totals.grossCents)}</td>
                    <td className="m soft">{usd(c.totals.commissionCents)}</td>
                    <td className="m">{usd(c.totals.payoutCents)}</td>
                    <td>
                      {c.disposition === 'payable' && (row ? 'drafted' : 'not drafted')}
                      {c.disposition !== 'payable' && c.disposition.replace('_', ' ')}
                      {c.blockers.length > 0 && (
                        <span className="mini">{c.blockers.join(' ')}</span>
                      )}
                      {row?.failureReason && <span className="mini warn">{row.failureReason}</span>}
                    </td>
                    <td className="m">
                      {row && c.disposition === 'payable' && (
                        <form className="inline" action={sendOne}>
                          <input type="hidden" name="payoutId" value={row.id} />
                          <SubmitButton className="adm-btn-q">
                            Send {usd(row.payoutCents)}
                          </SubmitButton>
                        </form>
                      )}
                      {row && row.status !== 'paid' && row.status !== 'sending' && (
                        <form className="inline" action={voidOne}>
                          <input type="hidden" name="payoutId" value={row.id} />
                          <input type="hidden" name="reason" value="voided from the payouts screen" />
                          <SubmitButton className="adm-btn-q">Void</SubmitButton>
                        </form>
                      )}
                      {/* The note she gets on send. Shown on a paid Stripe
                          row so a maker who did not get it, or deleted it,
                          can be told again without anything being resent
                          that moves money. */}
                      {row?.status === 'paid' && row.paidVia === 'stripe' && (
                        <form className="inline" action={notifyOne}>
                          <input type="hidden" name="payoutId" value={row.id} />
                          <SubmitButton className="adm-btn-q">Email her</SubmitButton>
                        </form>
                      )}
                      {row?.stripeTransferId && <span className="soft code">{row.stripeTransferId}</span>}
                      {row?.status === 'paid' && row.paidVia !== 'stripe' && (
                        <span className="soft">{row.paidVia}{row.note ? ` · ${row.note}` : ''}</span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>

          {/* Money that went out another way. Without this the totals lie by
              exactly the amount somebody already sent. */}
          <div className="man">
            <h2 className="adm-h2">Record a payment made another way</h2>
            <p className="mini">
              For a maker who never finished Stripe, or one who was paid before this
              screen existed. This records what happened; it does not send anything.
            </p>
            <form action={recordManual}>
              <label>
                <span className="soft">Code</span>
                <input className="inp" name="code" placeholder="MM15" required />
              </label>
              <label>
                <span className="soft">How</span>
                <select className="inp" name="paidVia" defaultValue="venmo">
                  <option value="venmo">Venmo</option>
                  <option value="zelle">Zelle</option>
                  <option value="check">Check</option>
                  <option value="other">Other</option>
                </select>
              </label>
              <label>
                <span className="soft">Reference</span>
                <input className="inp" name="reference" placeholder="Venmo note, cheque number" />
              </label>
              <SubmitButton className="adm-btn">Record it</SubmitButton>
            </form>
          </div>

          <p className="mini" style={{ marginTop: 24 }}>
            Figures read from Shopify at {board.at}. A draft freezes them; nothing
            recomputes a payout once it is written.
          </p>
        </>
      )}
    </div>
  )
}
