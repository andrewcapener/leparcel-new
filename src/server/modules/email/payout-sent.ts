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
 * The two-hop timing is stated plainly rather than softened. A maker told
 * "payment sent" who then waits nine days writes in on day three feeling
 * misled; one told "first payments take 7 to 14 days" waits. Stripe will not
 * waive that hold, so promising faster would only move the complaint.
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
  /** True while Stripe is still holding this account's first bank payout. */
  firstPayout: boolean
}

/** The timing sentence, which is the whole reason for the email. */
export function arrivalWords(firstPayout: boolean): string {
  return firstPayout
    ? 'The money is in your Stripe account now. Stripe holds the first payment to a new account for 7 to 14 days while it verifies you, then moves it to your bank automatically. You do not need to do anything.'
    : 'The money is in your Stripe account now. Stripe moves it to your bank automatically, usually within two business days.'
}

export function payoutSentText(p: PayoutSent): string {
  return [
    `Hi ${p.contact || 'there'},`,
    '',
    `Your ${p.showName} payment is on its way.`,
    '',
    `${usd(p.amountCents)} sent to ${p.shopName}.`,
    '',
    arrivalWords(p.firstPayout),
    '',
    `You can see it, and check where your bank details are pointed, at ${EXPRESS_LOGIN}.`,
    '',
    'Any questions, just reply to this.',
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
    sub: name ? `Thanks for a great weekend, ${esc(name)}.` : 'Thanks for a great weekend.',
    inner:
      fieldRows(rows) +
      paragraphs([arrivalWords(p.firstPayout)]) +
      button({ href: EXPRESS_LOGIN, label: 'SEE IT AT STRIPE' }) +
      paragraphs(['Any questions, just reply to this.']) +
      fieldRows([{ label: 'Your Mermade ID', value: p.vendorCode }]),
    footer: 'Elise + Team @ Mermade Market',
  })
}
