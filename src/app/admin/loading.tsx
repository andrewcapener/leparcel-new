/**
 * What the admin shows while a screen is being built.
 *
 * Every admin route is force-dynamic, and two of them (/admin/payouts and
 * /admin/statements) read every order back from Shopify before they can
 * render a single figure. Without this file the browser simply sat on the
 * previous page for those seconds with nothing to say, which is the thing
 * Drew described: you click, and nothing happens.
 *
 * Bars in roughly the shape of what is coming rather than a spinner, so the
 * page appears to be assembling instead of stalling. It costs one render and
 * no data.
 */
export default function Loading() {
  return (
    <div className="skel" aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading</span>
      <div className="skel-bar" style={{ width: '22%', height: 26 }} />
      <div className="skel-bar" style={{ width: '38%', height: 10 }} />
      <div className="skel-bar" style={{ width: '100%', height: 54, marginTop: 26 }} />
      {[92, 86, 94, 80, 88, 74, 90, 83].map((w, i) => (
        <div key={i} className="skel-bar" style={{ width: `${w}%` }} />
      ))}
    </div>
  )
}
