'use client'

// formatDateLong (not formatDateOnlyLong): createdAt is a real UTC instant, so
// it must render through Calgary's timezone. formatDateOnlyLong reads UTC
// fields literally and is only for the date-only invoice fields — using it here
// would print the previous day for any booking created after 6pm Calgary time.
import { formatDateLong } from '@/lib/dateFormat'

// Deliberately MONOCHROME — these labels are overwhelmingly printed on plain
// black-and-white office printers. That rules out two things the first draft
// got wrong:
//   1. No filled dark panels. Browsers default "background graphics" to OFF,
//      so a white-on-black header silently prints as white-on-WHITE — an
//      invisible company name. Black ink on white can't fail that way, and it
//      uses a fraction of the toner.
//   2. No brand green in the text. It renders as an indistinct mid-grey in
//      mono, so every line is set in black. (The logo image is the one
//      exception — it is the only branding left on the label.)
// Hierarchy is therefore carried entirely by type weight, size and black
// rules — which is also exactly how real thermal carrier labels are built.
const INK        = '#000000'
const INK_MUTED  = '#444444'   // still solid in mono; avoids washed-out greys

// 4x6in (101.6 x 152.4mm) is the universal shipping-label format — the thermal
// size USPS/UPS/FedEx/DHL all print to. The label is therefore ALWAYS laid out
// at exactly 4x6; `mode` only changes which page it is printed onto:
//   'label' -> the page itself is 4x6 (a real thermal label printer)
//   'sheet' -> the page is the printer's default paper (Letter/A4) and the
//              label carries a dashed cut line so it can be trimmed out
const LABEL_W = '4in'
const LABEL_H = '6in'

// Company contact block, printed beside the logo in the header. Kept local
// rather than shared: the invoice stores its own companyPhone/companyEmail
// per document, so there is no existing constant to reuse and exactly one
// consumer here. Values mirror the live site — the phone and email are the
// public ones from the landing navbar and Contact page
// (src/components/landing/Navbar.js), NOT the privacy policy's Privacy
// Officer line, and the URL is APP_BASE_URL without the scheme.
const COMPANY_WEBSITE = 'www.gfdelivery.ca'
const COMPANY_PHONE   = '+1 825-488-2316'
const COMPANY_EMAIL   = 'info@gfdelivery.ca'

function findStop(booking, type) {
  return (booking?.stops ?? []).find((s) => s.type === type) ?? null
}

/**
 * The multi-package shape stores one DB object; a label print job is one page
 * per entry in packageDetails.packages[]. The legacy single-package shape
 * ({kind, weightLbs}, no packages[]) always prints exactly one page, same as
 * before this feature existed — this helper is the one place that decides
 * page count, so BookingLabel and triggerLabelPrint can't disagree on it.
 */
function getLabelPackages(booking) {
  const packages = booking?.packageDetails?.packages
  return Array.isArray(packages) && packages.length > 0 ? packages : null
}

const S = {
  // Two columns: logo on the left, contact details stacked on the right.
  // space-between pushes them to opposite edges so the contact block reads as
  // its own column rather than text trailing off the logo.
  header: {
    padding: '0.1in 0.18in',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '0.14in',
    borderBottom: `3px solid ${INK}`,
    flexShrink: 0,
  },
  logo: {
    // The logo is taller than the contact column beside it, so it alone sets
    // the header height — every extra 0.01in here comes straight off the
    // content below. 0.8in is the most that still lets the longest realistic
    // label (3-line addresses + a note at the form's 150-char cap) fit the
    // 6in page; the surrounding padding was tightened to afford it.
    width: '0.8in',
    height: '0.8in',
    objectFit: 'contain',
    display: 'block',
    flexShrink: 0,
  },
  contact: {
    textAlign: 'right',
    fontSize: '9.5pt',
    fontWeight: 600,
    lineHeight: 1.38,
    color: INK,
    minWidth: 0,
  },

  // The three content zones FLEX rather than sitting at their natural height.
  // A 4x6 label carries only four short fields, so there is always well over
  // an inch of slack — the first version pooled all of it into one centred
  // block, which split it into a void above AND below the address. Flexing
  // every zone instead shares that slack out, so it reads as generous padding
  // inside evenly-weighted bands.
  //
  // Note `1 1 auto`, NOT the `flex: 1` shorthand: `flex: 1` means basis 0,
  // which equalises the ZONES, handing the emptiest zone the most slack. A
  // basis of `auto` starts each zone at its content height and shares out
  // only the leftover, so the padding comes out even. From and To grow
  // equally, matching their now-identical type sizes — an unequal grow here
  // would just reintroduce the size imbalance as lopsided padding.
  fromZone: {
    flex: '1 1 auto',
    minHeight: 0,
    padding: '0.09in 0.18in',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    overflow: 'hidden',
    borderBottom: `1px solid ${INK}`,
  },
  toZone: {
    flex: '1 1 auto',
    minHeight: 0,
    padding: '0.09in 0.18in',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    overflow: 'hidden',
    // No border-bottom: the footer below draws its own border-top, and on a
    // single-package booking (no packageZone) this zone sits directly above
    // it — two adjacent 1px rules print as one thick, slightly uneven line.
  },
  // Only rendered for a multi-package booking's numbered pages — notes now
  // print inside their own From/Deliver-to zone instead (see partyNote).
  packageZone: {
    flex: '0.7 1 auto',
    minHeight: 0,
    padding: '0.09in 0.18in',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    overflow: 'hidden',
    borderTop: `1px solid ${INK}`,
  },

  // Sender and recipient are set IDENTICALLY — same size, weight and colour.
  // Carrier labels normally make the recipient dominant and the sender fine
  // print, but equal weighting was chosen for this label. Only the heading
  // differs: "DELIVER TO" carries slightly more weight than "FROM" so the two
  // zones stay instantly distinguishable at a glance without changing the
  // size of either address.
  zoneLabel: {
    fontSize: '8.5pt',
    fontWeight: 700,
    letterSpacing: '0.16em',
    textTransform: 'uppercase',
    color: INK,
    marginBottom: '0.05in',
  },
  zoneLabelStrong: {
    fontSize: '8.5pt',
    fontWeight: 800,
    letterSpacing: '0.16em',
    textTransform: 'uppercase',
    color: INK,
    marginBottom: '0.05in',
  },
  partyName: {
    fontSize: '15pt',
    fontWeight: 700,
    lineHeight: 1.12,
    letterSpacing: '-0.4pt',
  },
  partyAddress: {
    fontSize: '11.5pt',
    fontWeight: 600,
    lineHeight: 1.28,
    color: INK,
    marginTop: '0.05in',
    display: '-webkit-box',
    WebkitLineClamp: 3,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },
  partyBuzzCode: {
    fontSize: '10pt',
    fontWeight: 600,
    color: INK_MUTED,
    marginTop: '0.03in',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  // A stop's own note, printed inside its From/Deliver-to zone (not pooled
  // with the other stop's note) so it's unambiguous which leg it belongs to.
  // Smaller and muted relative to partyAddress — it's supplementary context,
  // not part of the address itself. No line-clamp: the textarea that writes
  // this already caps it at NOTES_MAX_CHARS (BookingForm.js), so there is
  // nothing further to truncate here — it just wraps. The root label frame's
  // own overflow:hidden is still the final safety net against spilling a
  // second page, same as every other field on this label.
  partyNote: {
    fontSize: '10.5pt',
    fontWeight: 500,
    lineHeight: 1.3,
    color: INK_MUTED,
    marginTop: '0.04in',
  },
  partyNoteLabel: {
    fontWeight: 700,
    color: INK,
  },
  // Printed only when a booking has more than one package, in packageZone —
  // absent entirely for a single-package label, which keeps its layout
  // byte-for-byte unchanged.
  packageLine: {
    fontSize: '12pt',
    fontWeight: 700,
    color: INK,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  packageLineMuted: {
    fontWeight: 500,
    color: INK_MUTED,
  },

  footer: {
    padding: '0.08in 0.18in 0.11in',
    fontSize: '8pt',
    color: INK_MUTED,
    textAlign: 'center',
    borderTop: `1px solid ${INK}`,
    flexShrink: 0,
  },
  footerStrong: {
    fontWeight: 700,
    color: INK,
  },
  cutHint: {
    fontSize: '7pt',
    color: INK_MUTED,
    marginTop: '0.08in',
    fontFamily: "'Segoe UI', -apple-system, sans-serif",
  },
}

/**
 * The printable 4x6 shipping label. Styling is all inline on purpose — this
 * renders into a detached print window that has no stylesheet of its own, so
 * Tailwind classes would not apply (same reason InvoicePDF.js is inline-styled).
 */
export default function BookingLabel({
  booking,
  mode = 'label',
  logoSrc = '/images/logo.png',
  // packageIndex: 1-based position of the package THIS page is for.
  // packageCount: total packages in the booking.
  // Both are omitted (undefined) for a single-package booking, which keeps
  // every prop and render path below byte-for-byte unchanged from before
  // this feature existed. triggerLabelPrint always passes both together.
  packageIndex,
  packageCount,
}) {
  if (!booking) return null

  const pickup  = findStop(booking, 'pickup')
  const dropoff = findStop(booking, 'dropoff')

  // Only render package content once there's more than one — a one-package
  // booking has nothing to disambiguate and should look exactly as it always
  // has. `pkg` is this page's own entry, looked up by the 1-based index.
  const showPackage = packageCount > 1 && packageIndex >= 1
  const pkg = showPackage ? getLabelPackages(booking)?.[packageIndex - 1] : null

  const bookedOn = formatDateLong(booking.createdAt, { fallback: '' })

  const root = {
    width: LABEL_W,
    height: LABEL_H,
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    // A shipping label spilling onto a second page is always a bug, so the
    // frame hard-clips instead. Long values are line-clamped individually
    // above, which keeps the clip from ever being what the customer sees.
    overflow: 'hidden',
    background: '#ffffff',
    color: INK,
    fontFamily: "'Segoe UI', -apple-system, 'Helvetica Neue', Arial, sans-serif",
    ...(mode === 'sheet' ? { border: '1px dashed #888888' } : {}),
  }

  return (
    <>
      <div style={root}>
        <div style={S.header}>
          {/* The logo is now the ONLY company branding on the label, so it
              carries real alt text — if the image fails to load, that text is
              all that identifies the sender. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={logoSrc} alt="Go Fast Delivery Inc." style={S.logo} />
          <div style={S.contact}>
            <div>{COMPANY_WEBSITE}</div>
            <div>{COMPANY_PHONE}</div>
            <div>{COMPANY_EMAIL}</div>
          </div>
        </div>

        <div style={S.fromZone}>
          <div>
            <div style={S.zoneLabel}>From</div>
            <div style={S.partyName}>{pickup?.contactName || '—'}</div>
            <div style={S.partyAddress}>{pickup?.address || '—'}</div>
            {pickup?.buzzCode && <div style={S.partyBuzzCode}>Unit/Buzz: {pickup.buzzCode}</div>}
            {/* The CUSTOMER'S own note for this leg — stops[].notes, never
                stops[].driverNote (a driver adds that mid-route; it never
                belongs on a label printed before pickup). Printed inside its
                own stop's zone, not pooled with the other stop's note, so
                it's unambiguous which leg it's about. */}
            {pickup?.notes && (
              <div style={S.partyNote}><span style={S.partyNoteLabel}>Note: </span>{pickup.notes}</div>
            )}
          </div>
        </div>

        <div style={S.toZone}>
          <div>
            <div style={S.zoneLabelStrong}>Deliver to</div>
            <div style={S.partyName}>{dropoff?.contactName || '—'}</div>
            <div style={S.partyAddress}>{dropoff?.address || '—'}</div>
            {dropoff?.buzzCode && <div style={S.partyBuzzCode}>Unit/Buzz: {dropoff.buzzCode}</div>}
            {dropoff?.notes && (
              <div style={S.partyNote}><span style={S.partyNoteLabel}>Note: </span>{dropoff.notes}</div>
            )}
          </div>
        </div>

        {showPackage && (
          <div style={S.packageZone}>
            <div>
              <div style={S.zoneLabel}>Package {packageIndex} of {packageCount}</div>
              {pkg && (
                <div style={S.packageLine}>
                  {pkg.kind || 'Package'}
                  {pkg.weightLbs > 0 && <span style={S.packageLineMuted}> · {pkg.weightLbs} lbs</span>}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Job ID is the customer's own reference, so it carries a little
            more weight than the date beside it — it is what they scan for
            when matching a printed label back to their own records. Both
            parts are optional; the footer only renders if one is present. */}
        {(booking.jobId || bookedOn) && (
          <div style={S.footer}>
            {booking.jobId && <span style={S.footerStrong}>Job ID {booking.jobId}</span>}
            {booking.jobId && bookedOn && ' · '}
            {bookedOn && `Booked ${bookedOn}`}
          </div>
        )}
      </div>

      {mode === 'sheet' && (
        <div style={S.cutHint}>Cut along the dashed line and attach to your package.</div>
      )}
    </>
  )
}

/** Window/document title, which is also the filename if the user "prints" to PDF. */
export function getLabelFilename(booking) {
  const token = (booking?.trackingToken ?? '').replace(/[^a-zA-Z0-9-_]/g, '')
  return token ? `Shipping-Label-${token}` : 'Shipping-Label'
}

/**
 * Print the label for `booking`.
 *
 * `mode`: 'label' = a 4x6 page (thermal label printer)
 *         'sheet'  = the printer's default paper with a dashed cut line
 *
 * Returns false if the print window could not be opened (popup blocker), so
 * the caller can surface that instead of appearing to do nothing.
 */
export function triggerLabelPrint(booking, mode = 'label') {
  if (!booking) return false

  // Opened synchronously, inside the click that called this. Deferring
  // window.open() until after an await/import resolves loses the user-gesture
  // association and popup blockers then reject it.
  const win = window.open('', '_blank', 'width=460,height=780')
  if (!win) return false

  const filename = getLabelFilename(booking)
  const page = mode === 'sheet'
    // size:auto honours whatever paper the printer actually has (Letter in
    // Canada, A4 elsewhere) instead of forcing one and triggering a rescale.
    ? '@page { size: auto; margin: 0.4in; }'
    : `@page { size: ${LABEL_W} ${LABEL_H}; margin: 0; }`

  // One booking == one or more packages == one or more pages in this SAME
  // print job (one popup, one dialog). A legacy/single-package booking has
  // no packages[] and prints exactly one page, same as before this existed.
  const packages = getLabelPackages(booking)
  const pageCount = packages?.length || 1

  win.document.title = filename
  win.document.head.innerHTML = `
    <meta charset="utf-8">
    <title>${filename}</title>
    <style>
      * { box-sizing: border-box; margin: 0; padding: 0; }
      body { background: #fff; }
      ${page}
      @media print { body { margin: 0; } }
      /* Each .label-page is forced onto its own sheet except the last —
         a trailing forced break would print a blank extra page. */
      .label-page { page-break-after: always; break-after: page; }
      .label-page:last-child { page-break-after: auto; break-after: auto; }
    </style>
  `

  // react/react-dom are already in the client bundle, so these resolve from
  // cache — the dynamic import just keeps them out of this module's own
  // server-evaluated import graph (same approach as InvoicePDF.js).
  Promise.all([import('react-dom/client'), import('react')])
    .then(([{ createRoot }, { createElement, Fragment }]) => {
      if (win.closed) return

      const mountPoint = win.document.createElement('div')
      win.document.body.appendChild(mountPoint)

      const logoSrc = `${window.location.origin}/images/logo.png`
      const pages = Array.from({ length: pageCount }, (_, i) =>
        createElement(
          'div',
          { key: i, className: 'label-page' },
          createElement(BookingLabel, {
            booking,
            mode,
            // Absolute: the print window's own URL is about:blank, so a
            // relative src has no reliable base to resolve against.
            logoSrc,
            ...(pageCount > 1 ? { packageIndex: i + 1, packageCount: pageCount } : {}),
          }),
        ),
      )

      createRoot(mountPoint).render(createElement(Fragment, null, ...pages))

      // Let React paint, then wait for the logo(s) so it can't print blank.
      setTimeout(() => printWhenReady(win), 300)
    })
    .catch(() => { if (!win.closed) win.close() })

  return true
}

/** Fire the print dialog once images have settled (or we give up waiting). */
function printWhenReady(win) {
  let printed = false

  const fire = () => {
    if (printed || win.closed) return
    printed = true
    win.focus()
    win.print()
    setTimeout(() => { if (!win.closed) win.close() }, 1000)
  }

  const pending = Array.from(win.document.images).filter((img) => !img.complete)
  if (pending.length === 0) {
    fire()
    return
  }

  let settled = 0
  const onSettle = () => { if (++settled >= pending.length) fire() }
  pending.forEach((img) => {
    img.addEventListener('load', onSettle)
    img.addEventListener('error', onSettle)
  })

  // Never hang the dialog on an image that never resolves.
  setTimeout(fire, 2000)
}
