import { MLoader } from './MLoader'

/**
 * What the admin shows while a screen is being built.
 *
 * Every admin route is force-dynamic, and two of them (/admin/payouts and
 * /admin/statements) read every order back from Shopify before they can
 * render a single figure. Without this file the browser simply sat on the
 * previous page for those seconds with nothing to say, which is the thing
 * Drew described: you click, and nothing happens.
 *
 * The mark sits where the page heading will be, and the bars stand in for
 * the table under it, so the screen looks like it is assembling rather than
 * stalling. One render, no data, no layout shift when the real page lands.
 */
export default function Loading() {
  return (
    <div className="skel" aria-busy="true">
      <div className="skel-head">
        <MLoader size={38} label="Loading this screen" />
      </div>
      <div className="skel-bar" style={{ width: '38%', height: 10 }} />
      <div className="skel-bar" style={{ width: '100%', height: 54, marginTop: 26 }} />
      {[92, 86, 94, 80, 88, 74, 90, 83].map((w, i) => (
        <div key={i} className="skel-bar" style={{ width: `${w}%` }} />
      ))}
    </div>
  )
}
