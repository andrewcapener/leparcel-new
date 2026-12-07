import { shell, button, paragraphs, fieldRows, esc, type Field } from './shell'
import { usd } from '@/lib/money'

/**
 * "Your money is on its way."
 *
 * Wheelhouse Wood Works was paid $446.99, Stripe's ledger showed it by name,
 * and she wrote in to say she had seen nothing. Both true. Her money was
 * sitting in her own Stripe account at that moment and she had no way to
 * know, because the only two parties who could see it were Stripe and us.
 *
 * Drew: "I want them to feel like payment is on the way."
 *
 * So this says the one thing a maker cannot find out for herself: the money
 * exists, it is hers, it is at Stripe, and here is when it reaches her bank.
 * The waiting is not the problem. Waiting with no information is.
 *
 * The two-hop timing is stated, but gently and last. A maker told only
 * "payment sent" who then waits nine days writes in on day three feeling
 * misled, so the wait has to appear somewhere; a maker who has already
 * waited three weeks should not open the email to a hard number about
 * waiting longer. Hence a soft range at the end. Stripe will not waive that
 * hold, so promising faster would only move the complaint.
 *
 * Never a bank account number, never a Stripe account id, never a transfer
 * id (rule 9). She does not need them and an inbox is not where they belong.
 */

const EXPRESS_LOGIN = 'https://connect.stripe.com/express_login'

export type PayoutSent = {
  contact: string
  shopName: string
  showName: string
  amountCents: number
  vendorCode: string
  /** How many of her pieces sold. Warmth that is true, rather than filler. */
  itemsSold: number
  /** True while Stripe is still holding this account's first bank payout. */
  firstPayout: boolean
}

/**
 * The one line that is about HER weekend rather than about our process.
 *
 * Elise wanted the email warmer, and the temptation with a warmer email is
 * to reach for an adjective. docs/12-VOICE is explicit that warmth comes
 * through specifics, so this says the one specific thing we actually know
 * and she would like to hear: how many of her pieces somebody carried out
 * of the building. It is on the payout record already, frozen with the
 * money, so it is true for this show forever.
 *
 * Empty at zero, which should never reach an email but would read as a
 * taunt if it did.
 */
export function piecesLine(itemsSold: number, now: Date = new Date()): string {
  if (itemsSold <= 0) return ''

  /* Dated on purpose, and only as far as the date actually holds.
   *
   * The first version said "this weekend", three weeks after the show, which
   * is how the one sentence written to feel personal became the sentence
   * that proved nobody had reread it. "Home for the holidays" is Drew's and
   * it is better, because a maker's November pieces really were bought as
   * presents. It is also wrong by the first week of January and absurd after
   * the April show, so it is tied to the months it is true in rather than
   * typed into the template and forgotten.
   *
   * Pacific, because the show and everyone in this sentence are (rule 8). */
  const month = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'numeric' })
      .format(now),
  )
  const giftingSeason = month === 11 || month === 12

  if (giftingSeason) {
    return itemsSold === 1
      ? 'One of your pieces is home for the holidays.'
      : `${itemsSold} of your pieces are home for the holidays.`
  }
  return itemsSold === 1
    ? 'One of your pieces went home with someone.'
    : `${itemsSold} of your pieces went home with someone.`
}

/** The timing sentence, which is the whole reason for the email. */
export function arrivalWords(firstPayout: boolean): string {
  /* Led by the half that reassures, not the half that makes her wait.
   *
   * This used to open with "Stripe holds the first payment for 7 to 14 days",
   * which is accurate and, to a maker who has already waited three weeks,
   * reads as another fortnight of bad news in bold. Drew: "downplay the 7-14
   * day thing, it feels shitty knowing they've waited that long."
   *
   * So the money being hers and already moving comes first, and the wait is
   * a soft range at the end rather than a hard number at the front. Still
   * honest: promising two days and taking twelve is what produces the email
   * this one exists to prevent. */
  return firstPayout
    ? 'The money is in your Stripe account now and moves to your bank on its own. First payments take a little longer while Stripe verifies your account, usually a week or two. Nothing for you to do.'
    : 'The money is in your Stripe account now and moves to your bank on its own, usually within two business days. Nothing for you to do.'
}

export function payoutSentText(p: PayoutSent): string {
  return [
    `Hi ${p.contact || 'there'},`,
    '',
    `Thank you for being part of ${p.showName}. ${piecesLine(p.itemsSold)}`.trim(),
    '',
    `${usd(p.amountCents)} is on its way to you.`,
    '',
    arrivalWords(p.firstPayout),
    '',
    `You can see it, and check where your bank details are pointed, at ${EXPRESS_LOGIN}.`,
    '',
    'Thanks for being patient with us. Any questions, just reply to this.',
    '',
    'Elise + Team @ Mermade Market',
  ].join('\n')
}

export function payoutSentHtml(p: PayoutSent): string {
  /* The figure is the hero and is said ONCE. It was in the standfirst and
     again in the row beneath it, which reads as a form rather than as a note
     from a person, and made the Mermade ID sit between a maker and the only
     sentence on the page she actually needs. */
  const rows: Field[] = [
    { label: 'Amount', value: usd(p.amountCents), strong: true },
  ]
  const name = p.contact.trim()
  return shell({
    webFonts: true,
    eyebrow: `${p.showName} · ${p.shopName}`,
    heading: 'Your payment is on its way',
    sub: name
      ? `Thank you for being part of ${esc(p.showName)}, ${esc(name)}.`
      : `Thank you for being part of ${esc(p.showName)}.`,
    inner:
      fieldRows(rows) +
      paragraphs([
        /* Her weekend first, our process second. A maker who has been
           waiting opens this wanting to feel the show was worth doing, not
           to be walked through Stripe's settlement schedule. */
        ...(p.itemsSold > 0 ? [piecesLine(p.itemsSold)] : []),
        arrivalWords(p.firstPayout),
      ]) +
      button({ href: EXPRESS_LOGIN, label: 'SEE IT AT STRIPE' }) +
      paragraphs([
        /* "while we worked through every statement" was a machine's cadence:
           a clause nobody says out loud, doing the job of an apology without
           the honesty of one. */
        'Thanks for being patient with us. Any questions, just reply to this.',
      ]) +
      fieldRows([{ label: 'Your Mermade ID', value: p.vendorCode }]),
    footer: 'Elise + Team @ Mermade Market',
  })
}
