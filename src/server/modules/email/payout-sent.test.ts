import { piecesLine, arrivalWords, payoutSentText } from './payout-sent'

let failures = 0
const check = (n: string, ok: boolean, d = '') => {
  if (!ok) { failures++; console.error(`FAIL: ${n} ${d}`) }
}
const at = (iso: string) => new Date(iso)

/* ── the line that dates itself ─────────────────────────────────────────
   Its first version said "this weekend" three weeks after the show, so the
   one sentence written to feel personal was the one that proved nobody had
   reread it. "Home for the holidays" is true in November and December and
   absurd after the April show, so it is tied to the months it holds in. */

check('December says holidays',
  piecesLine(11, at('2026-12-07T12:00:00-08:00')) === '11 of your pieces are home for the holidays.')
check('November says holidays',
  piecesLine(126, at('2026-11-20T12:00:00-08:00')).includes('home for the holidays'))
check('one piece is singular',
  piecesLine(1, at('2026-12-07T12:00:00-08:00')) === 'One of your pieces is home for the holidays.')

check('January does not',
  piecesLine(11, at('2027-01-04T12:00:00-08:00')) === '11 of your pieces went home with someone.')
check('the spring show does not',
  piecesLine(11, at('2027-04-28T12:00:00-07:00')) === '11 of your pieces went home with someone.')
check('one piece is singular out of season',
  piecesLine(1, at('2027-04-28T12:00:00-07:00')) === 'One of your pieces went home with someone.')

check('nothing sold says nothing', piecesLine(0, at('2026-12-07T12:00:00-08:00')) === '')
check('a negative count says nothing', piecesLine(-3, at('2026-12-07T12:00:00-08:00')) === '')

/* The boundary, in Pacific and not in UTC (rule 8). A payout sent at 4pm on
   New Year's Eve in Dana Point is 00:00 on 1 January in UTC, and a naive
   getMonth() would wish her a happy new year a day early. */
check('the last minute of December is still the holidays',
  piecesLine(5, at('2026-12-31T23:59:00-08:00')).includes('holidays'))
check('midnight UTC on 1 January is still 31 December in Dana Point',
  piecesLine(5, at('2027-01-01T00:01:00Z')).includes('holidays'))
check('the first minute of January, Pacific, is not',
  piecesLine(5, at('2027-01-01T00:01:00-08:00')).includes('holidays') === false)

/* ── the wait, stated but not shouted ──────────────────────────────────── */
/* Elise, doing the arithmetic nobody else had: the show was 13 to 15
   November, so any forward-looking number reads as six weeks from the show.
   A first payout therefore promises no date at all. */
check('a first payout names no number of days',
  !/day|week|month/i.test(arrivalWords(true)), arrivalWords(true))
check('a first payout leads with the money, not the wait',
  arrivalWords(true).startsWith('The money is in your Stripe account now'))
check('a first payout still says she need do nothing',
  arrivalWords(true).includes('Nothing for you to do'))
check('a later payout says two business days',
  arrivalWords(false).includes('two business days'))
check('neither tells her to do anything',
  arrivalWords(true).includes('Nothing for you to do')
  && arrivalWords(false).includes('Nothing for you to do'))

/* ── what must never appear ────────────────────────────────────────────── */
const body = payoutSentText({
  contact: 'Shea', shopName: 'Wheelhouse Wood Works', showName: 'Fall 2026',
  amountCents: 44699, vendorCode: 'MM13', itemsSold: 11, firstPayout: true,
})
check('it never apologises',
  !/sorry|apolog|regret/i.test(body), body.slice(0, 80))
check('it never blames the delay on anything',
  !/delay|late|overdue/i.test(body))
check('it carries her name', body.includes('Shea'))
check('it carries the amount', body.includes('$446.99'))
check('it never leaks a transfer id or an account id',
  !/\btr_|\bacct_/.test(body))

if (failures > 0) { console.error(`\n${failures} check(s) failed.`); process.exit(1) }
console.log('payout email: dated only where the date holds, and never sorry')
