// Client-side photo conversion, run in the driver's browser before upload.
// Keeps native image-processing code out of the server entirely — sharp/
// libvips proved unreliable to deploy as a Vercel serverless native
// dependency (ERR_DLOPEN_FAILED: the platform binary wasn't reliably present
// in the deployed function despite being correctly listed in package-lock).
// The server (see uploadDeliveryPhoto in lib/s3.js) only validates the result
// is one of a small allowed set under the size cap — it never converts.
'use client'

// 0.82 mirrors the quality level used everywhere lossy export happens in this
// app — visually lossless for a proof-of-delivery photo, well below print/
// zoom-in scrutiny. Kept high deliberately: MAX_DIMENSION below does almost
// all of the size-reduction work, so quality doesn't need to drop to hit a
// reasonable file size. Used for both WebP and the JPEG fallback below —
// same visual target, just whichever format the browser can actually encode.
const EXPORT_QUALITY = 0.82

// The <input capture="environment"> file picker (route/page.js) opens the
// phone's native camera app, which returns full sensor resolution — commonly
// 3000-4000px+ on modern phones, sent here as a JPEG that can be 8-15MB
// before this function ever runs. Nobody views a proof-of-delivery photo at
// anywhere near that resolution (phone screen, admin panel) — a 1600px long
// edge is already sharp at any realistic viewing size, so downscaling to it
// cuts file size dramatically with no visible quality loss, unlike lowering
// EXPORT_QUALITY further (which trades real sharpness for smaller files, not
// just excess resolution nobody sees). This is a pure proportional resize —
// the full photo is kept, nothing is cropped — so a photo already at or
// under 1600px on its long edge passes through completely untouched.
const MAX_DIMENSION = 1600

// Tried in this order. WebP first (smallest at equal quality), then JPEG
// (smallest of the two universally-supported formats for photographic
// content), then PNG last — PNG is the one format the canvas spec actually
// GUARANTEES every implementation can produce, so it is the backstop that
// can never itself fail, not a fallback that might also be ignored. Every
// step is verified against the blob's OWN `.type` (see below) rather than
// assumed, which is what the first two cascade levels exist to catch.
const EXPORT_FORMATS = ['image/webp', 'image/jpeg', 'image/png']

/**
 * Converts an image File to a Blob ready for upload, auto-rotating from EXIF
 * orientation first (createImageBitmap's imageOrientation: 'from-image' —
 * supported by all current mobile/desktop browsers this app targets —
 * decodes the photo already right-side-up, since none of these encodings
 * carry orientation metadata forward the way the original file's EXIF tag
 * did) and downscaling to fit within MAX_DIMENSION on the long edge if it's
 * larger (see doc comment above) — the full frame is preserved either way,
 * this never crops.
 *
 * Walks EXPORT_FORMATS in order and accepts the first one the browser
 * actually honours, verified against the blob's OWN `.type` — never assumed
 * from which type was requested or whether a blob merely came back non-null.
 * This isn't optional defensiveness: canvas.toBlob returning a non-null blob
 * is NOT proof the requested format was produced. The canvas spec mandates
 * PNG export and treats every other format as strictly optional, so a
 * browser is fully spec-compliant if it silently substitutes PNG for ANY
 * requested type it doesn't support — confirmed in practice for iOS Safari/
 * WebKit's WebP encoding (including in-app browsers like WhatsApp's, which
 * share the same engine) via caniuse, current through iOS 26. A real device
 * was also seen substituting PNG for a requested JPEG, so this cannot stop
 * at "try WebP, then assume JPEG must work" — every requested format must be
 * individually verified, all the way down to PNG, which is why PNG is at
 * the end of EXPORT_FORMATS rather than treated as a failure case: once
 * every optional format has been tried, PNG is simply correct next, not
 * a sign something went wrong.
 *
 * Returns { blob, contentType } — contentType is the blob's OWN verified
 * type, never assumed, so callers always know exactly what they're
 * uploading and the server's allowlist (uploadDeliveryPhoto in lib/s3.js)
 * must accept everything in EXPORT_FORMATS. Throws only if canvas.toBlob
 * returns null for literally every format in the list, which the spec
 * only actually permits for PNG on a zero-size canvas — not expected here.
 */
export async function convertPhotoForUpload(file) {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  try {
    const longEdge = Math.max(bitmap.width, bitmap.height)
    const scale = longEdge > MAX_DIMENSION ? MAX_DIMENSION / longEdge : 1
    const width  = Math.round(bitmap.width * scale)
    const height = Math.round(bitmap.height * scale)

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    ctx.drawImage(bitmap, 0, 0, width, height)

    const toBlob = (type) => new Promise((resolve) => canvas.toBlob(resolve, type, EXPORT_QUALITY))

    let blob = null
    for (const requested of EXPORT_FORMATS) {
      const candidate = await toBlob(requested)
      if (candidate && candidate.type === requested) {
        blob = candidate
        break
      }
    }
    if (!blob) {
      throw new Error('This browser could not process the photo. Please update your browser and try again.')
    }
    return { blob, contentType: blob.type }
  } finally {
    bitmap.close()
  }
}
