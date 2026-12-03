/**
 * The Mermade M, turning.
 *
 * Drew: "can you have a little M loader on MM admin dash, a rotating M like
 * we did for housework dash."
 *
 * The path is the mark itself, lifted from public/brand/mermade-app-icon.svg
 * rather than redrawn, so it is the same letterform as the app icon and the
 * wordmark and cannot drift from them. It fills its own viewBox, which is the
 * glyph's real bounding box measured with getBBox, so `size` means what it
 * says and the thing never sits off-centre in a box of air.
 *
 * It turns on the Y axis rather than spinning flat. A flat 360 spends half
 * its time showing an upside-down M, which reads as a broken image; turning
 * through the vertical keeps it legible as an M at every frame where it is
 * legible as anything, and edge-on for the rest. It is a mark catching the
 * light, not a spinner wearing a logo.
 *
 * currentColor throughout, so it is white in the sidebar and ink on paper
 * with nothing to configure.
 */
const M_PATH =
  'M 236.566406 438.253906 C 236.453125 438.519531 236.261719 438.671875 235.957031 438.671875 L 234.363281 438.671875 C 234.058594 438.671875 233.871094 438.519531 233.753906 438.253906 L 229.84375 427.085938 C 229.652344 426.628906 229.234375 426.707031 229.234375 427.199219 L 229.234375 444.328125 C 229.234375 444.671875 229.046875 444.863281 228.703125 444.863281 L 224.945312 444.863281 C 224.601562 444.863281 224.414062 444.671875 224.414062 444.328125 L 224.414062 416.527344 C 224.414062 416.183594 224.601562 415.996094 224.945312 415.996094 L 229.957031 415.996094 C 230.261719 415.996094 230.453125 416.148438 230.566406 416.414062 L 234.820312 428.644531 C 234.972656 429.097656 235.351562 429.097656 235.503906 428.644531 L 239.757812 416.414062 C 239.871094 416.148438 240.0625 415.996094 240.363281 415.996094 L 245.378906 415.996094 C 245.722656 415.996094 245.910156 416.183594 245.910156 416.527344 L 245.910156 444.328125 C 245.910156 444.671875 245.722656 444.863281 245.378906 444.863281 L 241.617188 444.863281 C 241.277344 444.863281 241.085938 444.671875 241.085938 444.328125 L 241.085938 427.199219 C 241.085938 426.707031 240.667969 426.628906 240.480469 427.085938 Z M 236.566406 438.253906'

export function MLoader({
  size = 44,
  label = 'Loading',
}: {
  size?: number
  /** Announced to screen readers. The mark itself is decorative. */
  label?: string
}) {
  return (
    <span className="mload" role="status" aria-live="polite">
      <span className="mload__spin" style={{ width: size, height: size * (28.867 / 21.496) }}>
        <svg viewBox="224.414 415.996 21.496 28.867" aria-hidden="true" focusable="false">
          <path fill="currentColor" fillRule="nonzero" d={M_PATH} />
        </svg>
      </span>
      <span className="sr-only">{label}</span>
    </span>
  )
}
