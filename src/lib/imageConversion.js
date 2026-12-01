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

/**
 * Converts an image File to a Blob ready for upload, auto-rotating from EXIF
 * orientation first (createImageBitmap's imageOrientation: 'from-image' —
 * supported by all current mobile/desktop browsers this app targets —
 * decodes the photo already right-side-up, since neither WebP nor JPEG
 * encoding here carries orientation metadata forward the way the original
 * file's EXIF tag did) and downscaling to fit within MAX_DIMENSION on the
 * long edge if it's larger (see doc comment above) — the full frame is
 * preserved either way, this never crops.
 *
 * Tries WebP first, since it's smaller than JPEG at the same visual quality.
 * iOS Safari/WebKit (including in-app browsers like WhatsApp's, which share
 * the same engine — confirmed current through iOS 26 via caniuse) has never
 * implemented WebP canvas ENCODING: canvas.toBlob(..., 'image/webp', …)
 * there silently returns a PNG blob instead of failing, because the canvas
 * spec only mandates PNG export and treats every other format as optional —
 * so a blob existing is not proof the requested format was honoured. Checked
 * here via the returned blob's own `.type`, not a browser/UA sniff, since
 * that's the one thing that can't lie about what actually got encoded. When
 * WebP wasn't honoured, re-encodes the same already-decoded+resized canvas as
 * JPEG instead — universally supported (JPEG and PNG are the only two
 * formats every canvas implementation is required to support) and, unlike a
 * PNG fallback, still small for photographic content, so it stays well
 * within the server's size cap the same way WebP does.
 *
 * Returns { blob, contentType } — contentType is the blob's OWN verified
 * type, never assumed, so callers always know exactly what they're
 * uploading. Throws if the browser can't produce either format (canvas.
 * toBlob returning null is only actually documented for extremely old
 * browsers) — callers must treat that as a hard failure, not silently fall
 * back to uploading the original file, since the server only accepts the
 * formats this function can actually verify it produced.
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

    let blob = await toBlob('image/webp')
    if (!blob || blob.type !== 'image/webp') {
      blob = await toBlob('image/jpeg')
    }
    if (!blob) {
      throw new Error('This browser could not process the photo. Please update your browser and try again.')
    }
    return { blob, contentType: blob.type }
  } finally {
    bitmap.close()
  }
}
