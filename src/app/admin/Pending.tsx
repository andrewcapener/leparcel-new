'use client'

import { useFormStatus } from 'react-dom'
import { useLinkStatus } from 'next/link'

/**
 * Saying that something is happening.
 *
 * Drew: "anytime I press a button, it just feels like nothing happens, but
 * in reality it's loading."
 *
 * He is describing server actions. A form posted to one looks completely
 * inert while it runs: no spinner, no disabled state, no navigation, nothing
 * at all until the page re-renders. On the fast screens that is a second of
 * doubt. On the payouts screen, where Send calls Stripe and then waits for a
 * webhook round trip, it is several seconds of a person wondering whether
 * they pressed it, and the obvious thing to do about that is press it again.
 *
 * Which is exactly why this is here rather than filed as polish. Every guard
 * against a double payment is real and holds, but a UI that invites the
 * second press is still a bad UI, and the guards should be the net rather
 * than the plan.
 *
 * useFormStatus reads the state of the form it is rendered INSIDE, so this
 * has to be a child of the form rather than the thing holding the action.
 * That is the whole reason it is a separate component.
 */
export function SubmitButton({
  className = 'adm-btn',
  children,
  pendingLabel,
  ...rest
}: {
  className?: string
  children: React.ReactNode
  /** What it says while it works. Defaults to the label plus an ellipsis. */
  pendingLabel?: React.ReactNode
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className' | 'type'>) {
  const { pending } = useFormStatus()

  return (
    <button
      {...rest}
      type="submit"
      className={`${className}${pending ? ' is-working' : ''}`}
      disabled={pending || rest.disabled}
      aria-busy={pending || undefined}
    >
      {pending ? (pendingLabel ?? <>{children}<Dots /></>) : children}
    </button>
  )
}

/** Three dots that animate, for inside a button. Text, so it inherits the
 *  button's colour and never has to be themed. */
function Dots() {
  return <span className="dots" aria-hidden="true"><i>.</i><i>.</i><i>.</i></span>
}

/**
 * A link that admits it was clicked.
 *
 * The admin's slow screens are slow for a good reason: /admin/payouts and
 * /admin/statements both read every order back from Shopify before they can
 * render a figure. loading.tsx covers the gap with a skeleton, but only once
 * the navigation has actually begun, and the sidebar link itself still looks
 * untouched in the meantime.
 */
export function LinkPending() {
  const { pending } = useLinkStatus()
  return pending ? <span className="navdot" aria-hidden="true" /> : null
}
