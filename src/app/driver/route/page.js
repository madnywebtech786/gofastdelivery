'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import Spinner from '@/components/ui/Spinner'
import RouteUpdater from '@/components/realtime/RouteUpdater'
import VoiceGuide from '@/components/driver/VoiceGuide'
import { useToast } from '@/components/ui/Toast'
import { reverseGeocode, placesAutocomplete, placeDetails } from '@/lib/google-geocode'
import { enqueue as enqueueAction, subscribeQueue } from '@/lib/offline-queue'
import { convertPhotoForUpload } from '@/lib/imageConversion'
import { formatTime as formatTimeShared } from '@/lib/dateFormat'
import { Search, X, MapPin, Navigation, ArrowLeft, Camera } from 'lucide-react'
import OnlineIndicator from '@/components/ui/OnlineIndicator'
import SignaturePad from '@/components/driver/SignaturePad'


const DriverMap = dynamic(() => import('@/components/map/DriverMap'), {
  ssr: false,
  loading: () => (
    <div className="flex-1 flex items-center justify-center bg-gray-100">
      <Spinner size="lg" />
    </div>
  ),
})

// What to label the CTA button per stop type
function stopActionLabel(stop) {
  if (!stop) return 'Mark Complete'
  if (stop.stopType === 'endpoint') return 'Mark Route Complete'
  if (stop.stopType === 'pickup') return 'Confirm Pickup'
  return 'Confirm Delivery'
}

function formatETA(isoString) {
  if (!isoString) return null
  const buffered = new Date(isoString).getTime() + 3 * 60 * 1000
  return formatTimeShared(buffered, { fallback: null })
}

// Google Maps getCenter().lng() can return an un-normalized longitude (e.g.
// 246 instead of -114) after a large panTo that wraps across the antimeridian.
// Every downstream consumer (Geocoding, ORS, Google Routes) rejects values
// outside [-180, 180], so wrap it back into range at the point of capture.
function normalizeLng(lng) {
  let n = Number(lng)
  if (!Number.isFinite(n)) return n
  n = ((n + 180) % 360 + 360) % 360 - 180
  return n
}

// The end-point crosshair is a teardrop pin whose pointed TIP is what the driver
// aims. The SVG (height 44) is centred with marginBottom:22, placing the tip
// 11px below the container's geometric centre. map.getCenter() returns the
// centre coordinate, so we shift it down by the tip offset via the projection
// so the stored end-point matches where the tip points (not ~11px north of it).
const PIN_TIP_OFFSET_Y_PX = 11

// google.maps.Point lives in the CORE namespace (window.google.maps), not the
// 'maps' library import — read it from the global.
function tipLatLng(map) {
  const proj = map?.getProjection?.()
  const PointCtor = window.google?.maps?.Point
  if (!proj || !PointCtor) return null
  const scale = 2 ** map.getZoom()
  const centerWorld = proj.fromLatLngToPoint(map.getCenter())
  if (!centerWorld) return null
  const tipPoint = new PointCtor(centerWorld.x, centerWorld.y + PIN_TIP_OFFSET_Y_PX / scale)
  const obj = proj.fromPointToLatLng(tipPoint)
  if (!obj) return null
  return { lng: normalizeLng(obj.lng()), lat: obj.lat() }
}

export default function DriverRoutePage() {
  const router = useRouter()
  const toast = useToast()
  const voiceRef    = useRef(null)
  const routeRef    = useRef(null)
  const mapRef      = useRef(null)

  // ── GPS distance accumulation ───────────────────────────────────────────────
  // Accumulates metres driven on the current leg in memory + localStorage so
  // tab close / browser suspension doesn't lose the data. Flushed to the server
  // on every stop-complete, stop-failed, or reroute request — no extra calls.
  const distAccRef  = useRef(0)   // metres accumulated this leg (in-memory mirror)
  const lastGpsRef  = useRef(null) // last GPS position used for accumulation

  const GPS_STORAGE_KEY = 'gfd_leg_dist'

  function haversineM(a, b) {
    const R = 6371000
    const dLat = (b.lat - a.lat) * Math.PI / 180
    const dLng = (b.lng - a.lng) * Math.PI / 180
    const x = Math.sin(dLat/2)**2 +
      Math.cos(a.lat * Math.PI/180) * Math.cos(b.lat * Math.PI/180) * Math.sin(dLng/2)**2
    return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1-x))
  }

  // Read persisted value on mount (survives tab close)
  useEffect(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(GPS_STORAGE_KEY) ?? 'null')
      if (stored && typeof stored.acc === 'number') {
        distAccRef.current = stored.acc
        // lastGps is stale after tab close — do NOT resume from it (would add
        // spurious distance). Just keep the accumulated total and start fresh.
        lastGpsRef.current = null
      }
    } catch { /* ignore */ }
  }, [])

  function persistAcc(acc) {
    try { localStorage.setItem(GPS_STORAGE_KEY, JSON.stringify({ acc })) } catch { /* ignore */ }
  }

  // Below this, a tick-to-tick delta is treated as GPS noise, not real
  // movement, and is NOT added to the accumulator. Real phone GPS jitter
  // while stationary is typically 3-13m (multipath/atmospheric error) and
  // oscillates around the true position — it does not compound over time.
  // Confirmed against real production data: a driver's routes were showing
  // GPS-accumulated distance 2-500x their actual ORS-planned route distance
  // (e.g. 112mi accumulated against a 0.2mi planned route) because every tick
  // added its noise delta with no floor — over a full shift with hours of
  // idle time at stops/lights, that noise alone summed to tens of phantom
  // miles. Verified via simulation: with this floor + the anchor-hold logic
  // below, a stationary phone accumulates 0m of drift over a 4h simulated
  // shift, while real movement (including a slow 5km/h crawl) is preserved
  // to within ~1%.
  const GPS_NOISE_FLOOR_M = 15

  // Called on every GPS tick from watchPosition below
  function onGpsTick(pos) {
    const cur = { lat: pos.coords.latitude, lng: pos.coords.longitude }
    const last = lastGpsRef.current
    if (last) {
      const delta = haversineM(last, cur)
      // Ignore implausible jumps > 200m between ticks (GPS glitch / wake from suspension).
      // For suspension gaps, the visibility-change handler below adds a bridge instead.
      if (delta >= GPS_NOISE_FLOOR_M && delta < 200) {
        distAccRef.current += delta
        persistAcc(distAccRef.current)
        // Anchor only advances on confirmed real movement — a sub-floor tick
        // leaves lastGpsRef where it is, so jitter around a stable point
        // never compounds. The next real movement is still measured
        // correctly from this same anchor.
        lastGpsRef.current = cur
      }
      // else: below the noise floor — hold the anchor, add nothing.
    } else {
      lastGpsRef.current = cur
    }
  }

  // GPS watchPosition — fires every 1-3s while page is visible
  useEffect(() => {
    if (!navigator.geolocation) return
    const watchId = navigator.geolocation.watchPosition(
      onGpsTick,
      () => {},
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 10000 }
    )
    return () => navigator.geolocation.clearWatch(watchId)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Suspension bridge — when tab becomes visible again after being hidden,
  // compute haversine(lastPos → currentPos) × 1.25 to cover the gap
  useEffect(() => {
    function onVisible() {
      if (document.hidden) return
      const last = lastGpsRef.current
      if (!last || !navigator.geolocation) return
      navigator.geolocation.getCurrentPosition((pos) => {
        const cur = { lat: pos.coords.latitude, lng: pos.coords.longitude }
        const bridge = haversineM(last, cur) * 1.25
        // Only add bridge if meaningful (> 20m) and plausible (< 50km — rules out stale GPS)
        if (bridge > 20 && bridge < 50000) {
          distAccRef.current += bridge
          persistAcc(distAccRef.current)
        }
        lastGpsRef.current = cur
      }, () => {}, { enableHighAccuracy: false, timeout: 5000, maximumAge: 0 })
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Flush accumulated metres and reset for the next leg
  function flushAndResetDist() {
    const metres = Math.round(distAccRef.current)
    distAccRef.current = 0
    lastGpsRef.current = null
    try { localStorage.removeItem(GPS_STORAGE_KEY) } catch { /* ignore */ }
    return metres
  }
  const markerRef      = useRef(null)
  const mapsLibRef     = useRef(null)   // google.maps namespace for the end-point modal projection
  const pendingRouteRef = useRef(null)
  // Kept in a ref so handleRouteUpdate (useCallback) can always read the latest value
  const driverIdRef    = useRef(null)
  const driverPosRef   = useRef(null)
  const [newStopIds, setNewStopIds] = useState(new Set()) // bookingIds recently added — pulse briefly
  const [queueDepth, setQueueDepth] = useState(0)         // offline actions waiting to sync

  const [driverId, setDriverId] = useState(null)
  const [route, setRoute] = useState(null)
  const [driverPos, setDriverPos] = useState(null)
  // Keep refs in sync so handleRouteUpdate closure always has fresh values
  useEffect(() => { driverIdRef.current  = driverId  }, [driverId])
  useEffect(() => { driverPosRef.current = driverPos }, [driverPos])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [sheetOpen, setSheetOpen] = useState(true)
  const [activeStopIndex, setActiveStopIndex] = useState(0)
  const [completing, setCompleting] = useState(false)
  // Failed-stop modal state — open when driver taps Failed Pickup/Dropoff
  // (single stop) or Fail Selected (batch). `stopIndexes`/`stops` always hold
  // one entry for a single-stop fail — the same modal/handler serves both.
  const [failedModal, setFailedModal] = useState(null) // { stopIndexes: number[], stops: object[] } | null
  const [failureReason, setFailureReason] = useState('')
  const [submittingFailure, setSubmittingFailure] = useState(false)

  // ETA timeline: which stop is currently expanded in the sheet
  // null = show timeline list, number = show that stop's detail view
  const [expandedStopIndex, setExpandedStopIndex] = useState(null)

  // Optional driver-entered note per stop (pickup/dropoff), typed before
  // confirming — keyed by stopIndex so switching between stops in the
  // timeline doesn't lose a half-typed note. Cleared for a stop once it's
  // successfully confirmed (see handleStopComplete).
  const [driverNoteByStop, setDriverNoteByStop] = useState({})

  // Optional signature capture, dropoff stops only. Keyed by stopIndex so
  // switching stops in the timeline doesn't lose a captured-but-not-yet-
  // confirmed signature. `signaturePadOpenFor` is the stopIndex currently
  // showing the full-screen capture overlay, or null when closed.
  const [signatureByStop, setSignatureByStop] = useState({}) // { [stopIndex]: { dataUrl } } — not yet uploaded; see handleStopComplete
  const [signaturePadOpenFor, setSignaturePadOpenFor] = useState(null)

  // Optional name of the person who signed — dropoff only, travels alongside
  // the signature (plain text, sent directly in the stop-complete body, no
  // separate upload step needed unlike the signature drawing itself).
  const [signerNameByStop, setSignerNameByStop] = useState({})

  // Optional proof-of-pickup/dropoff photos — BOTH stop types, unlike
  // signature. Keyed by stopIndex; each entry is an array of
  // { dataUrl, key, uploading, error } so multiple photos can be staged,
  // previewed, and independently retried before the stop is confirmed.
  // `key` is set once the photo has actually been uploaded to S3 (staged,
  // same two-phase pattern as signature) — only entries with a `key` are
  // sent along when the driver taps Confirm.
  const [photosByStop, setPhotosByStop] = useState({})

  // Batch-select mode — driver can check off several not-yet-completed stops
  // (typically sharing one address) and confirm/fail them together instead of
  // one at a time. Only meaningful in the timeline list view.
  const [batchMode, setBatchMode] = useState(false)
  const [selectedStopIndexes, setSelectedStopIndexes] = useState(new Set())
  const [batchSubmitting, setBatchSubmitting] = useState(false)

  const [endPointStep, setEndPointStep] = useState('idle')  // 'idle'|'modal'|'ready'|'loaded'
  const [endPoint, setEndPoint] = useState(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [selectedEndPoint, setSelectedEndPoint] = useState(null)
  const [confirmingEndPoint, setConfirmingEndPoint] = useState(false)
  const [endPointError, setEndPointError] = useState('')
  const searchDebounceRef  = useRef(null)
  const searchAbortRef     = useRef(null)
  const reverseAbortRef    = useRef(null)
  // Session token groups autocomplete keystrokes + place details into one billing unit
  const searchSessionRef   = useRef(crypto.randomUUID())
  async function loadRoute() {
    setLoading(true)
    setError('')
    try {
      // 1. Get session
      const meRes = await fetch('/api/auth/me')
      if (!meRes.ok) throw new Error('Not authenticated')
      const me = await meRes.json()
      setDriverId(me.userId)

      // 2. Get GPS + route data in parallel
      const [posResult, routeRes] = await Promise.all([
        new Promise((resolve) => {
          if (!navigator.geolocation) return resolve(null)
          navigator.geolocation.getCurrentPosition(
            (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
            () => resolve(null),
            { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 }
          )
        }),
        fetch(`/api/drivers/${me.userId}/route-data?t=${Date.now()}`, { cache: 'no-store' }),
      ])

      if (posResult) setDriverPos(posResult)

      if (routeRes.status === 404) { setError('no_route'); return }
      if (!routeRes.ok) throw new Error('Failed to load route')

      let routeData = await routeRes.json()

      // Check if route already has an end-point saved in DB
      if (routeData.endPoint) {
        // End-point already set — skip modal and proceed with reroute
        setEndPoint(routeData.endPoint)
        setEndPointStep('ready')
        pendingRouteRef.current = { routeData, posResult }
      } else {
        // No end-point yet — show modal and pause route loading
        pendingRouteRef.current = { routeData, posResult }
        setEndPointStep('modal')
        setLoading(false)
        return
      }

      // If we have the driver's GPS position, re-optimize from their current location.
      // This ensures stop 1 is always the nearest stop, not the first-created one.
      if (posResult) {
        try {
          const rerouteRes = await fetch(`/api/drivers/${me.userId}/reroute`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              currentLng: posResult.lng,
              currentLat: posResult.lat,
              endPoint: routeData.endPoint || null,
            }),
          })
          if (rerouteRes.ok) {
            const { route: optimized } = await rerouteRes.json()
            if (optimized) routeData = optimized
          }
        } catch {
          // Non-fatal — fall through with original order
        }
      }

      const allStops = routeData.optimizedStops ?? []
      const resumeIndex = allStops.findIndex((s) => !s.completedAt)
      if (resumeIndex === -1) { setError('no_route'); return }

      setRoute(routeData)
      routeRef.current = routeData
      setActiveStopIndex(resumeIndex)
      setExpandedStopIndex(resumeIndex)
    } catch (err) {
      setError(err.message || 'Failed to load route')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { loadRoute() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Subscribe to offline-queue depth so the UI can show "Syncing…" when
  // stop-complete retries are pending after a connectivity drop.
  useEffect(() => subscribeQueue(setQueueDepth), [])

  // Wake lock — prevent screen sleep while driver is on the route page.
  // Re-acquired on tab visibility change (iOS releases it when backgrounded).
  useEffect(() => {
    if (!('wakeLock' in navigator)) return
    let wakeLock = null
    let released = false

    async function acquire() {
      if (released) return
      try {
        wakeLock = await navigator.wakeLock.request('screen')
      } catch {
        // Permission denied or unavailable — non-fatal
      }
    }

    function onVisible() {
      if (!document.hidden) acquire()
    }

    acquire()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      released = true
      document.removeEventListener('visibilitychange', onVisible)
      wakeLock?.release().catch(() => {})
    }
  }, [])

  // Re-sync on wake: when the tab becomes visible again or the browser reports
  // 'online', re-fetch /route-data. This covers the common case where the
  // phone was locked, Pusher dropped, and our local state is stale.
  useEffect(() => {
    if (!driverId) return
    let cancelled = false

    async function resync() {
      try {
        const res = await fetch(`/api/drivers/${driverId}/route-data?t=${Date.now()}`, { cache: 'no-store' })
        if (!res.ok || cancelled) return
        const fresh = await res.json()
        if (!fresh?.optimizedStops) return
        routeRef.current = fresh
        setRoute(fresh)
        const resumeIdx = fresh.optimizedStops.findIndex((s) => !s.completedAt)
        setActiveStopIndex(resumeIdx === -1 ? fresh.optimizedStops.length : resumeIdx)
      } catch { /* offline — queue will retry */ }
    }

    function onVisible() { if (!document.hidden) resync() }
    function onOnline()  { resync() }

    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onOnline)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onOnline)
    }
  }, [driverId])

  // Initialize Google Maps when end-point modal opens.
  // Does NOT wait for driverPos — defaults to Calgary centre so the map always
  // renders immediately. If GPS is available, flies to driver position.
  useEffect(() => {
    if (endPointStep !== 'modal') return

    const CALGARY = { lat: 51.0447, lng: -114.0719 }
    let destroyed = false

    ;(async () => {
      try {
        const { Loader } = await import('@googlemaps/js-api-loader')
        const loader = new Loader({
          apiKey:    process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY,
          version:   'weekly',
          libraries: ['maps', 'marker'],
        })

        const mapsLib   = await loader.importLibrary('maps')
        const markerLib = await loader.importLibrary('marker')
        if (destroyed) return

        const { Map } = mapsLib
        const { AdvancedMarkerElement } = markerLib

        const mapContainer = document.getElementById('endpoint-map')
        if (!mapContainer || destroyed) return

        const initialCenter = driverPos ? { lat: driverPos.lat, lng: driverPos.lng } : CALGARY

        const map = new Map(mapContainer, {
          center:           initialCenter,
          zoom:             14,
          mapId:            process.env.NEXT_PUBLIC_GOOGLE_MAPS_ID ?? 'DEMO_MAP_ID',
          disableDefaultUI: true,
          zoomControl:      true,
          gestureHandling:  'greedy',
        })
        mapRef.current = map
        mapsLibRef.current = mapsLib

        // Captures the pin-TIP coordinate (falls back to centre if projection
        // isn't ready). We do NOT reverse-geocode here or while panning — the
        // street address is fetched once when the driver taps "Set End-Point".
        const capture = () => {
          const tip = tipLatLng(map)
          const lng = tip ? tip.lng : normalizeLng(map.getCenter().lng())
          const lat = tip ? tip.lat : map.getCenter().lat()
          setSelectedEndPoint((prev) =>
            prev?.lng === lng && prev?.lat === lat
              ? prev
              : { lng, lat, address: `${lat.toFixed(4)}, ${lng.toFixed(4)}` }
          )
        }

        // Seed once the projection is ready so the first reading uses the tip.
        // event lives in the CORE namespace (window.google.maps), not mapsLib.
        window.google.maps.event.addListenerOnce(map, 'idle', capture)

        // Track the crosshair tip as the driver pans — coordinate label only.
        map.addListener('center_changed', capture)

        // Add blue dot at driver's GPS position if available
        if (driverPos) {
          const el = document.createElement('div')
          el.style.cssText = `
            width:20px;height:20px;border-radius:50%;background:#2563eb;
            border:3px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.35);
          `
          new AdvancedMarkerElement({
            map,
            position: { lat: driverPos.lat, lng: driverPos.lng },
            content:  el,
          })
        }
      } catch (err) {
        console.error('[endpoint-modal] Google Maps init failed:', err)
      }
    })()

    return () => {
      destroyed = true
      reverseAbortRef.current?.abort()
      mapRef.current = null
    }
  }, [endPointStep]) // driverPos intentionally excluded — map must render regardless of GPS

  // When end-point is confirmed and ready, load the route with reroute
  useEffect(() => {
    if (endPointStep !== 'ready' || !pendingRouteRef.current || !driverId || !endPoint) return

    const { routeData, posResult } = pendingRouteRef.current
    const processRoute = async () => {
      try {
        let finalRoute = routeData

        if (posResult) {
          try {
            const rerouteRes = await fetch(`/api/drivers/${driverId}/reroute`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                currentLng: posResult.lng,
                currentLat: posResult.lat,
                endPoint,
              }),
            })
            if (rerouteRes.ok) {
              const data = await rerouteRes.json()
              if (data.route) finalRoute = data.route
            } else {
              const errData = await rerouteRes.json()
              console.error('[route] reroute error:', errData)
            }
          } catch (err) {
            console.error('[route] reroute request failed:', err)
          }
        }

        const allStops = finalRoute.optimizedStops ?? []
        const resumeIndex = allStops.findIndex((s) => !s.completedAt)
        if (resumeIndex === -1) {
          setError('All stops appear to be completed. Please refresh or contact support.')
          return
        }

        setRoute(finalRoute)
        routeRef.current = finalRoute
        setActiveStopIndex(resumeIndex)
        setExpandedStopIndex(resumeIndex)
        setEndPointStep('loaded')
      } catch (err) {
        console.error('[route] Error processing route:', err)
        setError(err.message || 'Failed to load route')
      }
    }

    processRoute()
  }, [endPointStep, driverId, endPoint])

  const handleRouteUpdate = useCallback((newRoute) => {
    // Only accept a Pusher route:updated payload if it has optimizedStops.
    // Booking status change events share the driver channel but carry no route data.
    if (!newRoute?.optimizedStops) return

    const prevRoute = routeRef.current
    const prevPhase = prevRoute?.routePhase ?? 'pickup'
    const prevStopKeys = new Set(
      (prevRoute?.optimizedStops ?? []).map((s) => `${s.bookingId}:${s.stopType}`)
    )

    // Merge notice sent by bulk-assign when new bookings were added mid-route
    const mergeNotice = newRoute._mergeNotice
    const addedBookingIds = new Set(mergeNotice?.addedBookingIds ?? [])

    // Detect brand-new stops that weren't in the previous route
    const newlyAddedStops = (newRoute.optimizedStops ?? []).filter(
      (s) => s.bookingId && !prevStopKeys.has(`${s.bookingId}:${s.stopType}`)
    )

    routeRef.current = newRoute
    setRoute(newRoute)

    const resumeIndex = (newRoute.optimizedStops ?? []).findIndex((s) => !s.completedAt)
    if (resumeIndex === -1) {
      setActiveStopIndex(newRoute.optimizedStops.length)
    } else {
      setActiveStopIndex(resumeIndex)
    }

    // Show a toast + chime + voice announcement when stops were added mid-route
    if (newlyAddedStops.length > 0 && prevRoute) {
      const n = newlyAddedStops.length
      toast?.info?.('Route updated', `${n} new stop${n > 1 ? 's' : ''} added by dispatch.`)
      // Chime first so the driver notices the phone before the spoken line starts.
      voiceRef.current?.chime()
      voiceRef.current?.speak(
        n === 1
          ? 'A new stop has been added to your route.'
          : `${n} new stops have been added to your route.`
      )

      // Mark new stops for visual pulse (3s)
      const pulseIds = addedBookingIds.size > 0
        ? addedBookingIds
        : new Set(newlyAddedStops.map((s) => s.bookingId))
      setNewStopIds(pulseIds)
      setTimeout(() => setNewStopIds(new Set()), 3000)

      // Trigger server reroute with live GPS so new stops are optimised immediately.
      // DriverMap always has the latest GPS in driverPosRef; we mirror it here too.
      // Non-fatal — driver already sees the new stops; natural off-route detection
      // will reoptimise if this call fails.
      if (mergeNotice) {
        const pos = driverPosRef.current
        const id  = driverIdRef.current
        if (pos && id) {
          // Flush distance accumulated so far on the current leg before reroute
          const drivenMeters = flushAndResetDist()
          fetch(`/api/drivers/${id}/reroute`, {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ currentLng: pos.lng, currentLat: pos.lat, drivenMeters }),
          }).catch(() => {})
        }
      }

      return
    }

    // Phase-transition announcement (legacy behaviour)
    const phase = newRoute.routePhase ?? 'pickup'
    const wasPickup = prevPhase === 'pickup'
    if (phase === 'dropoff' && wasPickup) {
      voiceRef.current?.speak('All packages collected. Starting delivery run. Follow the new route.')
    } else if (prevRoute) {
      voiceRef.current?.speak('Route updated. Follow the new directions.')
    }
  }, [toast])

  function handleSearchEndPoint(query) {
    setSearchQuery(query)

    clearTimeout(searchDebounceRef.current)
    searchAbortRef.current?.abort()
    searchAbortRef.current = null

    if (!query.trim()) {
      setSearchResults([])
      setSearchLoading(false)
      return
    }

    setSearchLoading(true)

    // Debounce: fire after 350ms of no typing
    searchDebounceRef.current = setTimeout(async () => {
      const controller = new AbortController()
      searchAbortRef.current = controller
      try {
        // placesAutocomplete returns [{ placeId, description }]
        const results = await placesAutocomplete(query, searchSessionRef.current, controller.signal)
        setSearchResults(results.slice(0, 5))
      } catch (err) {
        if (err?.name !== 'AbortError') setSearchResults([])
      } finally {
        if (searchAbortRef.current === controller) {
          setSearchLoading(false)
          searchAbortRef.current = null
        }
      }
    }, 350)
  }

  async function selectSearchResult(result) {
    setSearchQuery('')
    setSearchResults([])

    try {
      // Resolve placeId → { lng, lat, address } and close the billing session
      const place = await placeDetails(result.placeId, searchSessionRef.current)
      // Rotate session token — next search is a new billing unit
      searchSessionRef.current = crypto.randomUUID()

      if (mapRef.current && place) {
        mapRef.current.panTo({ lat: place.lat, lng: place.lng })
        // Tight zoom (20) so the crosshair lands precisely on the searched spot.
        mapRef.current.setZoom(20)
        // Crosshair center_changed will update selectedEndPoint automatically
      }
    } catch {
      // Non-fatal — user can still pan manually
      searchSessionRef.current = crypto.randomUUID()
    }
  }

  async function handleUseCurrentLocation() {
    if (driverPos && mapRef.current) {
      mapRef.current.panTo({ lat: driverPos.lat, lng: driverPos.lng })
      mapRef.current.setZoom(16)
    }
  }

  async function handleConfirmEndPoint() {
    if (!selectedEndPoint || !driverId) {
      setEndPointError('Please select an end-point first')
      return
    }
    setConfirmingEndPoint(true)
    setEndPointError('')
    try {
      // Recompute the tip coordinate from the live map so a never-panned map
      // (no center_changed) still stores the tip, not stale state.
      const tip = mapRef.current ? tipLatLng(mapRef.current) : null
      const base = tip ? { ...selectedEndPoint, lng: tip.lng, lat: tip.lat } : selectedEndPoint

      // Resolve the real street address now (the only reverse geocode in this
      // flow — we no longer geocode while panning). Fall back to the coordinate
      // label if it fails; the endpoint is still usable either way.
      let endPointToSave = base
      try {
        const { address } = await reverseGeocode(base.lng, base.lat)
        if (address) endPointToSave = { ...base, address }
      } catch { /* keep coordinate label */ }

      const res = await fetch(`/api/drivers/${driverId}/set-endpoint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endPoint: endPointToSave }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || 'Failed to set end-point')
      }
      setEndPoint(endPointToSave)
      setEndPointStep('ready')
    } catch (err) {
      setEndPointError(err.message || 'Failed to set end-point')
      console.error('Error confirming end-point:', err)
    } finally {
      setConfirmingEndPoint(false)
    }
  }

  // Purely local — captures the drawn signature into component state as a
  // data URL. Deliberately does NOT upload to S3 yet: the image must only
  // be written to storage once the driver actually taps "Confirm Delivery"
  // (handleStopComplete below), not the moment the driver finishes drawing.
  // This avoids ever staging an S3 object for a signature the driver drew
  // but the customer/driver decided not to use.
  function handleSignatureConfirm(stopIndex, dataUrl) {
    setSignatureByStop((prev) => ({ ...prev, [stopIndex]: { dataUrl } }))
    setSignaturePadOpenFor(null)
  }

  // Also purely local — nothing has been uploaded yet at this point (see
  // above), so there is nothing in S3 to clean up here.
  function handleRemoveSignature(stopIndex) {
    setSignatureByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
  }

  const MAX_PHOTOS_PER_STOP = 3

  // Purely local — exactly the same staging pattern as
  // handleSignatureConfirm above. Nothing is uploaded to S3 until the driver
  // actually taps Confirm (see handleStopComplete), so a photo taken then
  // discarded, or a stop the driver navigates away from, never leaves an
  // object in storage.
  //
  // No raw-file size check here (there used to be one, rejecting anything
  // over 5MB straight off the camera) — that checked the file BEFORE
  // conversion, which is the wrong number: a phone camera photo is commonly
  // 8-15MB at full resolution, but convertPhotoForUpload (called later, in
  // handleStopComplete) downscales to a 1600px long edge before encoding, so
  // the actual uploaded size ends up in the low hundreds of KB regardless of
  // how large the original was. The old check was rejecting perfectly fine
  // photos based on a size that was never going to be uploaded. The size
  // that actually matters is checked server-side, post-conversion, in
  // uploadDeliveryPhoto (lib/s3.js) — its error already surfaces to the
  // driver via the upload failure handling below in handleStopComplete.
  function handlePhotoCapture(stopIndex, file) {
    if (!file) return
    const existing = photosByStop[stopIndex] ?? []
    if (existing.length >= MAX_PHOTOS_PER_STOP) {
      toast?.error?.('Photo limit reached', `You can add up to ${MAX_PHOTOS_PER_STOP} photos per stop.`)
      return
    }
    const localId = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const dataUrl = URL.createObjectURL(file)
    setPhotosByStop((prev) => ({
      ...prev,
      [stopIndex]: [...(prev[stopIndex] ?? []), { localId, dataUrl, file }],
    }))
  }

  // Also purely local — nothing has been uploaded yet at this point (see
  // above), so there is nothing in S3 to clean up here. Same reasoning as
  // handleRemoveSignature.
  function handleRemovePhoto(stopIndex, localId) {
    const entry = (photosByStop[stopIndex] ?? []).find((p) => p.localId === localId)
    if (entry?.dataUrl) URL.revokeObjectURL(entry.dataUrl)
    setPhotosByStop((prev) => ({
      ...prev,
      [stopIndex]: (prev[stopIndex] ?? []).filter((p) => p.localId !== localId),
    }))
  }

  async function handleStopComplete(stop, stopIndex) {
    if (!driverId || completing) return

    const stopPhotos = photosByStop[stopIndex] ?? []

    setCompleting(true)
    try {
      const pos = driverPos
      const driverNote = (driverNoteByStop[stopIndex] ?? '').trim()
      const signatureEntry = signatureByStop[stopIndex]
      const signerName = stop.stopType === 'dropoff' ? (signerNameByStop[stopIndex] ?? '').trim() : ''

      // Upload the signature to S3 now — the very first thing that happens
      // on "Confirm Delivery", not a moment before. Nothing is written to
      // storage just because the driver finished drawing/previewed it; only
      // an actual confirm tap stages the object. If this upload fails (e.g.
      // offline), bail out of the whole confirm attempt without flushing GPS
      // distance or touching stop-complete — the driver just retries the tap
      // once connectivity is back, and the drawn signature is still held
      // locally (signatureByStop is untouched here on failure).
      let signatureKey = null
      if (signatureEntry?.dataUrl && stop.bookingId) {
        try {
          const sigRes = await fetch(`/api/drivers/${driverId}/signature`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dataUrl: signatureEntry.dataUrl, bookingId: String(stop.bookingId) }),
          })
          if (!sigRes.ok) {
            const data = await sigRes.json().catch(() => ({}))
            toast?.error?.('Could not save signature', data?.error ?? 'Try again.')
            return
          }
          const data = await sigRes.json()
          signatureKey = data.key
        } catch {
          toast?.error?.('Could not save signature', 'Check your connection and try again.')
          return
        }
      }

      // Upload staged photos to S3 now, exactly the same two-phase pattern
      // as the signature above (stage locally on capture, upload only at
      // Confirm). If ANY photo fails to upload, bail out of the whole
      // confirm attempt the same way the signature does — but first delete
      // whichever photos in this batch DID already succeed, so a partial
      // failure never leaves orphaned objects the driver has no way to see
      // or clean up (they'll just retry the whole confirm, which re-uploads
      // everything fresh from the still-staged local files).
      const photoKeys = []
      if (stopPhotos.length > 0 && stop.bookingId) {
        for (const photo of stopPhotos) {
          try {
            // Convert in-browser before upload — the server accepts
            // image/webp, image/jpeg, or image/png (see uploadDeliveryPhoto
            // in lib/s3.js) so it never needs native image-processing code
            // at runtime. convertPhotoForUpload tries all three in that
            // order and verifies which one the browser's canvas actually
            // honoured — a browser can legally substitute PNG for ANY
            // requested format it doesn't support, confirmed in practice for
            // both WebP (iOS Safari/WebKit) and JPEG (a real device seen
            // doing this too) — see that function's own comment.
            let converted
            try {
              converted = await convertPhotoForUpload(photo.file)
            } catch (conversionErr) {
              for (const key of photoKeys) {
                fetch(`/api/drivers/${driverId}/photos`, {
                  method: 'DELETE',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ key }),
                }).catch(() => {})
              }
              toast?.error?.('Could not process photo', conversionErr?.message ?? 'Try again.')
              return
            }
            const { blob: photoBlob, contentType } = converted
            // Must cover every format convertPhotoForUpload can return —
            // kept here rather than imported, since the filename is a purely
            // cosmetic label for this one FormData entry (the server derives
            // its own S3 key extension from contentType, not this string).
            const PHOTO_FILENAMES = { 'image/webp': 'photo.webp', 'image/jpeg': 'photo.jpg', 'image/png': 'photo.png' }
            const filename = PHOTO_FILENAMES[contentType] ?? 'photo'
            const formData = new FormData()
            formData.append('file', photoBlob, filename)
            formData.append('bookingId', String(stop.bookingId))
            formData.append('stopType', stop.stopType)
            const photoRes = await fetch(`/api/drivers/${driverId}/photos`, { method: 'POST', body: formData })
            if (!photoRes.ok) {
              const data = await photoRes.json().catch(() => ({}))
              for (const key of photoKeys) {
                fetch(`/api/drivers/${driverId}/photos`, {
                  method: 'DELETE',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ key }),
                }).catch(() => {})
              }
              toast?.error?.('Could not save photo', data?.error ?? 'Try again.')
              return
            }
            const data = await photoRes.json()
            photoKeys.push(data.key)
          } catch {
            for (const key of photoKeys) {
              fetch(`/api/drivers/${driverId}/photos`, {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ key }),
              }).catch(() => {})
            }
            toast?.error?.('Could not save photo', 'Check your connection and try again.')
            return
          }
        }
      }

      const drivenMeters = flushAndResetDist()
      const body = {
        stopIndex,
        drivenMeters,
        currentLng: pos?.lng ?? null,
        currentLat: pos?.lat ?? null,
        ...(driverNote ? { driverNote } : {}),
        ...(signatureKey ? { signatureKey } : {}),
        ...(signerName ? { signerName } : {}),
        ...(photoKeys.length > 0 ? { photoKeys } : {}),
      }
      const url = `/api/drivers/${driverId}/stop-complete`
      // Stable key: stopIndex + stop signature — server guards on completedAt
      // so duplicate deliveries are safe. Key shape lets retries after reload
      // still match.
      const idempotencyKey = `stop:${driverId}:${route?._id ?? 'x'}:${stopIndex}`

      let updatedRoute = null
      let delivered    = false

      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-idempotency-key': idempotencyKey,
          },
          body: JSON.stringify(body),
        })
        if (res.ok) {
          const data = await res.json().catch(() => ({}))
          updatedRoute = data?.route ?? null
          delivered = true
          setDriverNoteByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
          setSignatureByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
          setSignerNameByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
          stopPhotos.forEach((p) => p.dataUrl && URL.revokeObjectURL(p.dataUrl))
          setPhotosByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
        } else if (res.status >= 500 || res.status === 408 || res.status === 429) {
          // Retryable — queue it. The signature/photos (if any) are already
          // uploaded and their keys are baked into the queued `body`, so the
          // eventual retry will still attach them correctly. Safe to clear
          // the local staged state here — the uploads already succeeded, so
          // there's nothing left to redo/remove locally for this attempt.
          enqueueAction({ url, body, idempotencyKey, label: `Confirm stop ${stopIndex + 1}` })
          toast?.info?.('Saved offline', 'Your confirmation will sync when you\u2019re back online.')
          setDriverNoteByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
          setSignatureByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
          setSignerNameByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
          stopPhotos.forEach((p) => p.dataUrl && URL.revokeObjectURL(p.dataUrl))
          setPhotosByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
        } else {
          const data = await res.json().catch(() => ({}))
          console.error('[stop-complete] failed:', data?.error)
          // stop-complete was rejected outright (non-retryable) \u2014 the
          // signature/photos were already uploaded above, so they're now
          // orphaned. Delete them; the driver's local previews are left in
          // place so retrying "Confirm Delivery" just re-uploads everything
          // fresh.
          if (signatureKey) {
            fetch(`/api/drivers/${driverId}/signature`, {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ key: signatureKey }),
            }).catch(() => {})
          }
          for (const key of photoKeys) {
            fetch(`/api/drivers/${driverId}/photos`, {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ key }),
            }).catch(() => {})
          }
          toast?.error?.('Could not confirm delivery', data?.error ?? 'Please try again.')
        }
      } catch {
        // Network error on the stop-complete call itself — the signature/
        // photos (if any) were already uploaded successfully above, so their
        // keys are baked into the queued body. Durable queue handles the
        // retry from here.
        enqueueAction({ url, body, idempotencyKey, label: `Confirm stop ${stopIndex + 1}` })
        stopPhotos.forEach((p) => p.dataUrl && URL.revokeObjectURL(p.dataUrl))
        setPhotosByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
        setSignerNameByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
        toast?.info?.('Saved offline', 'Your confirmation will sync when you\u2019re back online.')
        setDriverNoteByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
        setSignatureByStop((prev) => { const next = { ...prev }; delete next[stopIndex]; return next })
      }

      if (delivered && updatedRoute) {
        routeRef.current = updatedRoute
        setRoute(updatedRoute)
        const allStops = updatedRoute.optimizedStops ?? []
        const nextIndex = allStops.findIndex((s) => !s.completedAt)
        const resolvedNext = nextIndex === -1 ? allStops.length : nextIndex
        setActiveStopIndex(resolvedNext)
        // Return to timeline so driver sees all stops with updated ETAs
        setExpandedStopIndex(null)

        const next = allStops[resolvedNext]
        const newPhase = updatedRoute.routePhase ?? 'pickup'
        const wasLastPickup = newPhase === 'dropoff' && (route?.routePhase ?? 'pickup') === 'pickup'
        voiceRef.current?.speak(
          wasLastPickup
            ? 'All packages collected. Starting delivery run.'
            : next
              ? `Stop ${stopIndex + 1} complete. Head to ${next.address}`
              : 'All stops complete! Great work.'
        )
      }
    } finally {
      setCompleting(false)
    }
  }

  // Confirm several stops at once (batch mode) — same idempotency-key
  // approach as the single-stop path, keyed off the sorted index set so a
  // retry of the same batch matches. Not queued offline on failure (mirrors
  // handleStopFailed below, which also doesn't queue — batch actions are
  // deliberate multi-item submissions, not something to silently replay
  // later with a stale selection).
  async function handleBatchStopComplete() {
    if (!driverId || batchSubmitting || selectedStopIndexes.size === 0) return
    const stopIndexes = [...selectedStopIndexes].sort((a, b) => a - b)

    setBatchSubmitting(true)
    try {
      const pos = driverPos
      const drivenMeters = flushAndResetDist()
      const res = await fetch(`/api/drivers/${driverId}/batch-stop-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stopIndexes,
          drivenMeters,
          currentLng: pos?.lng ?? null,
          currentLat: pos?.lat ?? null,
        }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        toast?.error?.('Could not confirm stops', data?.error ?? 'Try again.')
        return
      }
      const data = await res.json().catch(() => ({}))
      const updatedRoute = data?.route ?? null
      if (updatedRoute) {
        routeRef.current = updatedRoute
        setRoute(updatedRoute)
        const allStops = updatedRoute.optimizedStops ?? []
        const nextIndex = allStops.findIndex((s) => !s.completedAt)
        setActiveStopIndex(nextIndex === -1 ? allStops.length : nextIndex)
      }
      const n = stopIndexes.length
      toast?.success?.(`${n} stop${n > 1 ? 's' : ''} confirmed`, '')
      voiceRef.current?.speak(n === 1 ? 'Stop complete.' : `${n} stops complete.`)
      setBatchMode(false)
      setSelectedStopIndexes(new Set())
    } catch {
      toast?.error?.('Could not confirm stops', 'Check your connection and try again.')
    } finally {
      setBatchSubmitting(false)
    }
  }

  async function handleStopFailed() {
    if (!driverId || !failedModal || submittingFailure) return
    const { stopIndexes, stops: failingStops } = failedModal
    const isBatch = stopIndexes.length > 1
    const reason = failureReason.trim()
    if (!reason) {
      toast?.warning?.('Reason required', 'Please describe why this stop failed.')
      return
    }

    setSubmittingFailure(true)
    try {
      const drivenMeters = flushAndResetDist()
      const url = isBatch
        ? `/api/drivers/${driverId}/batch-stop-failed`
        : `/api/drivers/${driverId}/stop-failed`
      const body = isBatch
        ? { stopIndexes, reason, drivenMeters }
        : { stopIndex: stopIndexes[0], reason, drivenMeters }
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        toast?.error?.('Could not mark failed', data?.error ?? 'Try again.')
        return
      }
      const data = await res.json().catch(() => ({}))
      const updatedRoute = data?.route ?? null
      if (updatedRoute) {
        routeRef.current = updatedRoute
        setRoute(updatedRoute)
        const allStops = updatedRoute.optimizedStops ?? []
        const nextIndex = allStops.findIndex((s) => !s.completedAt)
        setActiveStopIndex(nextIndex === -1 ? allStops.length : nextIndex)
      }
      if (isBatch) {
        toast?.success?.(`${failingStops.length} stops marked failed`, 'Admin can re-assign these bookings.')
        setBatchMode(false)
        setSelectedStopIndexes(new Set())
      } else {
        const label = failingStops[0].stopType === 'dropoff' ? 'Dropoff' : 'Pickup'
        toast?.success?.(`${label} marked failed`, 'Admin can re-assign this booking.')
      }
      setFailedModal(null)
      setFailureReason('')
      // Return to timeline view
      setExpandedStopIndex(null)

      // A failed pickup_and_dropoff pickup cancels its paired dropoff. That
      // dropoff was a waypoint the optimizer ordered the whole route around, so
      // removing it can make a different visit order optimal. Reroute from live
      // GPS to re-minimise the remaining path. Only worth it with 2+ stops left.
      // Non-fatal — the /reroute response is also pushed via Pusher, and the
      // existing order is still valid if this fails.
      if (data?.pairedDropoffCancelled && (data?.pendingCount ?? 0) >= 2) {
        const pos = driverPosRef.current
        if (pos) {
          // drivenMeters already flushed above on stop-failed — pass 0 here
          fetch(`/api/drivers/${driverId}/reroute`, {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ currentLng: pos.lng, currentLat: pos.lat, drivenMeters: 0 }),
          })
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => {
              const optimized = d?.route
              if (!optimized?.optimizedStops) return
              routeRef.current = optimized
              setRoute(optimized)
              const next = optimized.optimizedStops.findIndex((s) => !s.completedAt)
              setActiveStopIndex(next === -1 ? optimized.optimizedStops.length : next)
            })
            .catch(() => {})
        }
      }
    } catch {
      toast?.error?.('Could not mark failed', 'Check your connection and try again.')
    } finally {
      setSubmittingFailure(false)
    }
  }

  // When the active stop advances (after a confirm/fail completes the stop),
  // briefly show the timeline so the driver sees the full picture with the
  // checked stop. The detail for the new active stop is available via tap.
  // We intentionally do NOT auto-open the new stop detail here — the driver
  // may want to review the timeline before acting on the next stop.
  // (expandedStopIndex is set to null inside handleStopComplete / handleStopFailed)

  function handleGoHome() {
    router.push('/driver/home')
  }

  async function handleSignOut() {
    await fetch('/api/auth/logout', { method: 'POST' })
    router.replace('/driver_login')
  }

  // ── Loading state ───────────────────────────────────────────────────────────
  if (loading || endPointStep === 'ready') {
    return (
      <div className="w-full flex items-center justify-center min-h-screen" style={{ background: 'var(--bg)' }}>
        <div className="flex flex-col items-center text-center">
          <Spinner size="lg" />
          <p className="mt-3 text-sm" style={{ color: 'var(--fg-3)' }}>
            {endPointStep === 'ready' ? 'Optimizing your route...' : 'Loading route...'}
          </p>
        </div>
      </div>
    )
  }

  // ── End-point modal ──────────────────────────────────────────────────────────
  if (endPointStep === 'modal') {
    return (
      <div className="fixed inset-0 bg-gray-100 flex flex-col">
        {/* Header */}
        <div className="h-16 bg-white border-b border-border flex items-center justify-between px-4 shadow-sm">
          <h1 className="text-lg font-bold" style={{ color: 'var(--fg)' }}>Set Your End-Point</h1>
          <p className="text-xs" style={{ color: 'var(--fg-3)' }}>Pan map, then place</p>
        </div>

        {/* Accuracy tip — zoom in for a precise pin (lower zoom reads as "off"). */}
        <div
          className="flex items-start gap-2 px-4 py-2 text-xs"
          style={{ background: 'rgba(124,58,237,0.08)', borderBottom: '1px solid rgba(124,58,237,0.2)', color: '#6d28d9' }}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, marginTop: 1 }}>
            <circle cx="11" cy="11" r="7" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
            <line x1="11" y1="8" x2="11" y2="14" />
            <line x1="8" y1="11" x2="14" y2="11" />
          </svg>
          <span className="leading-snug">
            <strong className="font-semibold">Tip:</strong> Zoom in close and place the pin on the exact spot for accuracy.
          </span>
        </div>

        {/* Map Container */}
        <div className="flex-1 relative min-h-0">
          <div id="endpoint-map" style={{ width: '100%', height: '100%', minHeight: '100%' }} />

          {/* Crosshair - center pin indicator */}
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <svg width="36" height="44" viewBox="0 0 36 44"
              style={{ filter: 'drop-shadow(0 2px 4px rgba(0,0,0,.4))', marginBottom: 22 }}>
              <path d="M18 0C10.268 0 4 6.268 4 14c0 9.941 14 30 14 30S32 23.941 32 14C32 6.268 25.732 0 18 0z" fill="#7c3aed" />
              <circle cx="18" cy="14" r="6" fill="#fff" />
            </svg>
          </div>

          {/* Hint pill */}
          <div className="absolute top-3 left-1/2 -translate-x-1/2 bg-white/90 backdrop-blur-sm text-xs text-foreground px-3 py-1.5 rounded-full shadow border border-border pointer-events-none whitespace-nowrap">
            Pan the map to your end-point
          </div>

          {/* Two action buttons — bottom centre */}
          <div className="absolute bottom-14 left-1/2 -translate-x-1/2 flex gap-2 items-center">
            {/* GPS / current-location button — universally recognized crosshair icon */}
            <button
              type="button"
              onClick={handleUseCurrentLocation}
              disabled={confirmingEndPoint || !driverPos}
              title="Centre map on my current GPS location"
              className="w-11 h-11 rounded-full text-white flex items-center justify-center shadow-lg transition bg-blue-600 hover:bg-blue-700 active:bg-blue-800 disabled:opacity-50 disabled:cursor-not-allowed"
              style={{ flexShrink: 0 }}
            >
              {/* Standard GPS crosshair — same icon Google Maps / Apple Maps use */}
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="4" />
                <line x1="12" y1="2" x2="12" y2="6" />
                <line x1="12" y1="18" x2="12" y2="22" />
                <line x1="2" y1="12" x2="6" y2="12" />
                <line x1="18" y1="12" x2="22" y2="12" />
              </svg>
            </button>
            <button
              type="button"
              onClick={handleConfirmEndPoint}
              disabled={confirmingEndPoint || !selectedEndPoint}
              className="px-5 py-2.5 rounded-full text-white text-sm font-semibold shadow-lg transition bg-purple-600 hover:bg-purple-700 active:bg-purple-800 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
            >
              {confirmingEndPoint ? (
                <>
                  <svg width="14" height="14" viewBox="0 0 16 16" style={{ animation: 'spin 0.8s linear infinite' }}>
                    <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="25 10" />
                  </svg>
                  Setting…
                </>
              ) : (
                <>
                  <Navigation size={14} />
                  Set End-Point
                </>
              )}
            </button>
          </div>
        </div>

        {/* Search box */}
        <div className="absolute top-20 left-4 right-4 max-w-sm">
          <div className="relative flex items-center">
            <Search size={16} style={{ position: 'absolute', left: '12px', color: 'var(--fg-3)', flexShrink: 0 }} />
            <input
              type="text"
              placeholder="Search for a destination…"
              value={searchQuery}
              onChange={(e) => handleSearchEndPoint(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && searchQuery.trim()}
              className="w-full pl-10 pr-10 py-2.5 rounded-xl border border-border text-sm focus:outline-none focus:ring-2 focus:ring-accent bg-white shadow-sm"
            />
            {/* Right-side indicator: spinner while searching, X to clear */}
            {searchLoading ? (
              <div style={{ position: 'absolute', right: '10px' }}>
                <svg width="16" height="16" viewBox="0 0 16 16" style={{ animation: 'spin 0.8s linear infinite', color: 'var(--accent)' }}>
                  <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="25 10" />
                </svg>
              </div>
            ) : searchQuery ? (
              <button
                type="button"
                onClick={() => { setSearchQuery(''); setSearchResults([]) }}
                style={{ position: 'absolute', right: '10px', color: 'var(--fg-3)', lineHeight: 1 }}
              >
                <X size={14} />
              </button>
            ) : null}
          </div>

          {/* Search Results dropdown */}
          {(searchResults.length > 0 || (searchLoading && searchQuery)) && (
            <div className="absolute top-full left-0 right-0 mt-1 bg-white border border-border rounded-xl shadow-lg z-10 max-h-52 overflow-y-auto">
              {searchLoading && searchResults.length === 0 ? (
                <div className="px-3 py-3 flex items-center gap-2 text-sm" style={{ color: 'var(--fg-3)' }}>
                  <svg width="14" height="14" viewBox="0 0 16 16" style={{ animation: 'spin 0.8s linear infinite', flexShrink: 0 }}>
                    <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="25 10" />
                  </svg>
                  Searching…
                </div>
              ) : searchResults.map((result) => (
                <button
                  key={result.placeId}
                  onClick={() => selectSearchResult(result)}
                  className="w-full text-left px-3 py-2.5 hover:bg-gray-50 border-b border-border last:border-b-0 transition flex items-start gap-2.5"
                  style={{ color: 'var(--fg)' }}
                >
                  <MapPin size={13} style={{ color: '#7c3aed', flexShrink: 0, marginTop: '2px' }} />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold truncate">{result.description}</div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Error message */}
        {endPointError && (
          <div className="absolute bottom-24 left-4 right-4 bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-700">
            {endPointError}
          </div>
        )}
      </div>
    )
  }

  // ── No route assigned ───────────────────────────────────────────────────────
  if (error === 'no_route') {
    return (
      <div className="min-h-screen flex flex-col" style={{ background: 'var(--bg)' }}>
        <header className="border-b border-border px-4 h-14 flex items-center justify-between sticky top-0 z-40 bg-white shadow-sm">
          <span className="font-bold text-base" style={{ color: 'var(--fg)' }}>Navigation</span>
          <button
            onClick={handleSignOut}
            className="text-xs font-semibold px-3 py-1.5 rounded-full transition text-white active:opacity-90"
            style={{ background: 'var(--accent)' }}
          >
            Sign out
          </button>
        </header>
        <div className="flex-1 flex flex-col items-center justify-center px-8 text-center gap-4">
          <div className="w-20 h-20 rounded-full flex items-center justify-center bg-white border border-border shadow-sm">
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="var(--fg-3)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 11l19-9-9 19-2-8-8-2z" />
            </svg>
          </div>
          <div>
            <h2 className="text-lg font-bold" style={{ color: 'var(--fg)' }}>No Route Assigned</h2>
            <p className="text-sm mt-1" style={{ color: 'var(--fg-3)' }}>
              Waiting for the dispatcher to assign a booking to you.
            </p>
          </div>
          <button
            onClick={() => loadRoute()}
            className="flex items-center gap-2 text-sm font-semibold px-6 py-3 rounded-2xl transition text-white"
            style={{ background: 'var(--accent)', boxShadow: '0 4px 16px rgba(79,70,229,0.25)' }}
          >
            Retry
          </button>
          <button
            onClick={() => handleGoHome()}
            className="text-sm transition"
            style={{ color: 'var(--fg-3)' }}
          >
            Go to Dashboard
          </button>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex-1 flex items-center justify-center p-6 min-h-screen" style={{ background: 'var(--bg)' }}>
        <p className="text-sm text-center" style={{ color: 'var(--fg-3)' }}>{error}</p>
      </div>
    )
  }

  const stops = route?.optimizedStops ?? []
  const currentStop = stops[activeStopIndex]
  const allDone = activeStopIndex >= stops.length
  const routePhase = route?.routePhase ?? 'pickup'
  const pendingDropoffCount = route?.pendingDropoffs?.length ?? 0

  // ── Main map view ───────────────────────────────────────────────────────────
  return (
    <div className="fixed inset-0 flex flex-col bg-gray-100">

      {/* Top overlay — back + status pill (only when there's something to report) + sign out */}
      <div className="absolute top-0 left-0 right-0 z-40 flex items-center justify-between px-3 pt-3 pointer-events-none">
        <button
          onClick={() => handleGoHome()}
          className="pointer-events-auto shadow-md rounded-full h-9 sm:h-10 pl-2.5 pr-3.5 flex items-center gap-1.5 text-sm font-semibold text-white active:opacity-90"
          style={{ background: 'var(--accent)' }}
        >
          <ArrowLeft size={16} strokeWidth={2.5} />
          Back
        </button>
        <OnlineIndicator pending={queueDepth} wrapperClassName="pointer-events-auto bg-white shadow-md rounded-full px-2 h-9 flex items-center" />
        <button
          onClick={handleSignOut}
          className="pointer-events-auto shadow-md rounded-full px-3 sm:px-3.5 h-9 text-xs font-semibold text-white active:opacity-90"
          style={{ background: 'var(--accent)' }}
        >
          Sign out
        </button>
      </div>

      {/* Full-screen map */}
      <div className="flex-1 relative">
        <DriverMap
          route={route}
          activeStopIndex={activeStopIndex}
          driverPos={driverPos}
          driverId={driverId}
          onStepUpdate={(step, distM, stage) => voiceRef.current?.speakStep(step, distM, stage)}
          onReroute={handleRouteUpdate}
          onFlushDrivenMeters={flushAndResetDist}
          onArrival={(stopIdx) => {
            voiceRef.current?.speak('Arrived at destination')
            setSheetOpen(true)
            setExpandedStopIndex(stopIdx)
          }}
          newStopIds={newStopIds}
        />
      </div>

      {/* ── Bottom sheet ─────────────────────────────────────────────────────── */}
      <div className="absolute left-0 right-0 bottom-0 z-40">

        {/* ── Toggle bar — always visible peek, tappable to open/close ── */}
        <button
          type="button"
          onClick={() => {
            setSheetOpen((p) => !p)
            // Unlock speech synthesis + audio chime on first user tap (required by mobile browsers)
            voiceRef.current?.unlock()
          }}
          className="w-full bg-white rounded-t-3xl shadow-2xl px-4 flex items-center justify-between gap-3 focus:outline-none active:bg-gray-50"
          style={{
            touchAction: 'manipulation',
            minHeight: '64px',
            paddingTop: '14px',
            paddingBottom: sheetOpen ? '14px' : 'max(14px, env(safe-area-inset-bottom))',
          }}
        >
          {/* Left: stop info preview */}
          <div className="flex items-center gap-2 min-w-0 flex-1">
            {!allDone && currentStop ? (
              <>
                <span
                  className="w-2.5 h-2.5 rounded-full shrink-0"
                  style={{ backgroundColor: currentStop.stopType === 'endpoint' ? '#7c3aed' : currentStop.stopType === 'pickup' ? '#22c55e' : '#dc2626' }}
                />
                <div className="min-w-0">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                    {routePhase === 'pickup' ? 'Pickup run' : 'Delivery run'} · {activeStopIndex + 1}/{stops.length}
                    {currentStop.trackingToken && <> · #{currentStop.trackingToken}</>}
                    {currentStop.jobId && <> · Job {currentStop.jobId}</>}
                  </p>
                  <p className="text-sm font-semibold text-gray-900 truncate leading-tight">{currentStop.address}</p>
                </div>
              </>
            ) : allDone ? (
              <p className="text-sm font-semibold text-green-600">All stops complete!</p>
            ) : null}
          </div>

          {/* Right: arrow indicator */}
          <div
            className="shrink-0 w-8 h-8 rounded-full bg-gray-100 flex items-center justify-center transition-transform duration-300"
            style={{ transform: sheetOpen ? 'rotate(180deg)' : 'rotate(0deg)' }}
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
              <path d="M2 9L7 4L12 9" stroke="#374151" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </div>
        </button>

        {/* ── Expandable content — 55vh so timeline is comfortably scrollable ── */}
        <div
          className="bg-white overflow-y-auto transition-all duration-300 ease-out"
          style={{
            maxHeight: sheetOpen ? '55vh' : '0px',
            paddingBottom: sheetOpen ? 'env(safe-area-inset-bottom)' : '0px',
          }}
        >
          {allDone ? (
            <div className="px-4 pb-6 pt-2 text-center py-6">
              <p className="text-base font-bold text-gray-900">All stops completed!</p>
              <p className="text-sm text-gray-500 mt-1">Great work today.</p>
              <button
                onClick={() => handleGoHome()}
                className="mt-4 text-white text-sm font-semibold px-6 py-3 rounded-2xl w-full"
                style={{ background: 'var(--accent)' }}
              >
                Back to Dashboard
              </button>
            </div>
          ) : expandedStopIndex !== null && stops[expandedStopIndex] ? (
            /* ── Stop detail view ── */
            (() => {
              const stop = stops[expandedStopIndex]
              const stopIndex = expandedStopIndex
              const isActive = stopIndex === activeStopIndex
              const isDone = !!stop.completedAt
              const canConfirm = isActive && !isDone && !completing

              return (
                <div className="px-4 pb-4 pt-2">
                  {/* Back to timeline */}
                  <button
                    type="button"
                    onClick={() => setExpandedStopIndex(null)}
                    className="flex items-center gap-1.5 text-xs font-semibold mb-3"
                    style={{ color: 'var(--accent)' }}
                  >
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                      <path d="M9 2L4 7L9 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                    All stops
                  </button>

                  {/* Stop header */}
                  <div className="flex items-start gap-3 mb-3">
                    <div
                      className="shrink-0 w-9 h-9 rounded-full flex items-center justify-center text-white font-bold text-sm shadow-sm"
                      style={{
                        backgroundColor: isDone ? '#9ca3af' : stop.stopType === 'endpoint' ? '#7c3aed' : stop.stopType === 'pickup' ? '#16a34a' : '#dc2626',
                      }}
                    >
                      {isDone ? '✓' : stop.stopType === 'endpoint' ? 'E' : stopIndex + 1}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full"
                          style={{
                            color: stop.stopType === 'endpoint' ? '#7c3aed' : stop.stopType === 'pickup' ? '#16a34a' : '#dc2626',
                            backgroundColor: stop.stopType === 'endpoint' ? '#ede9fe' : stop.stopType === 'pickup' ? '#f0fdf4' : '#fff1f2',
                          }}
                        >
                          {stop.stopType === 'endpoint' ? 'End Point' : stop.stopType === 'pickup' ? 'Pickup' : 'Drop-off'}
                        </span>
                        {isActive && !isDone && (
                          <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-blue-100 text-blue-700">Current</span>
                        )}
                        {isDone && (
                          <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-gray-100 text-gray-500">Done</span>
                        )}
                      </div>
                      <p className="text-sm font-semibold text-gray-900 mt-1 leading-snug">{stop.address}</p>
                      {/* Unit/Buzz code — how to actually get into the building. */}
                      {stop.buzzCode && (
                        <p className="text-xs font-semibold text-gray-600 mt-0.5">Unit/Buzz: {stop.buzzCode}</p>
                      )}
                      {/* Tracking ID — the only way to tell apart two stops at
                          the same address when one order has to be failed. */}
                      {stop.trackingToken && (
                        <p className="text-xs font-bold text-gray-500 mt-0.5 tracking-wider">#{stop.trackingToken}</p>
                      )}
                      {/* Job ID — the customer's own optional reference. */}
                      {stop.jobId && (
                        <p className="text-xs font-bold text-gray-500 mt-0.5">Job ID {stop.jobId}</p>
                      )}
                      {stop.estimatedArrivalAt && !isDone && (
                        <p className="text-xs text-blue-600 font-semibold mt-0.5">ETA {formatETA(stop.estimatedArrivalAt)}</p>
                      )}
                    </div>
                  </div>

                  {/* Contact info */}
                  {(stop.contactName || stop.contactPhone) && (
                    <div className="bg-gray-50 rounded-2xl px-4 py-3 mb-3 flex items-center justify-between gap-4">
                      {stop.contactName && <span className="text-xs text-gray-600 font-medium">{stop.contactName}</span>}
                      {stop.contactPhone && (
                        <a href={`tel:${stop.contactPhone}`} className="text-xs text-blue-600 font-bold">
                          {stop.contactPhone}
                        </a>
                      )}
                    </div>
                  )}

                  {/* Notes — customer's own note (read-only) and, once this
                      stop has been completed, the driver's own saved note
                      read back (the textarea below is only offered on the
                      currently-active, not-yet-completed stop, so this is
                      the only place a completed stop's driver note is still
                      visible after moving past it). */}
                  {stop.notes && (
                    <div className="bg-gray-50 rounded-2xl px-4 py-3 mb-3">
                      <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400 mb-0.5">Customer note</p>
                      <p className="text-xs text-gray-700">{stop.notes}</p>
                    </div>
                  )}
                  {isDone && stop.driverNote && (
                    <div className="bg-amber-50 rounded-2xl px-4 py-3 mb-3">
                      <p className="text-[10px] font-bold uppercase tracking-wide text-amber-600 mb-0.5">Driver note</p>
                      <p className="text-xs text-amber-700">{stop.driverNote}</p>
                    </div>
                  )}

                  {/* Package type */}
                  {stop.packageKind && (
                    <div className="bg-gray-50 rounded-2xl px-4 py-3 mb-3">
                      <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400 mb-0.5">Package Type</p>
                      <p className="text-xs font-semibold text-gray-700">{stop.packageKind}</p>
                    </div>
                  )}

                  {/* Optional driver note — typed before confirming this stop.
                      Separate from stop.notes above (the customer's own note,
                      read-only here). Only offered for the active, confirmable
                      pickup/dropoff stop — not the endpoint, not a done stop. */}
                  {isActive && !isDone && (stop.stopType === 'pickup' || stop.stopType === 'dropoff') && (
                    <div className="mb-3">
                      <label className="text-[10px] font-bold uppercase tracking-wide text-gray-400 mb-1 block">
                        Add a note (optional)
                      </label>
                      <textarea
                        value={driverNoteByStop[stopIndex] ?? ''}
                        onChange={(e) => {
                          const val = e.target.value.slice(0, 500)
                          setDriverNoteByStop((prev) => ({ ...prev, [stopIndex]: val }))
                        }}
                        placeholder={stop.stopType === 'pickup' ? 'e.g. picked up from front desk' : 'e.g. left at door, no answer'}
                        rows={2}
                        maxLength={500}
                        className="w-full rounded-2xl border border-gray-200 bg-white px-3 py-2.5 text-xs text-gray-700 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-200 focus:border-blue-300 resize-none"
                      />
                    </div>
                  )}

                  {/* Optional signature capture — dropoff only, active stop only */}
                  {isActive && !isDone && stop.stopType === 'dropoff' && (
                    <div className="mb-3">
                      {signatureByStop[stopIndex] ? (
                        <div className="rounded-2xl border border-green-200 bg-green-50 px-4 py-3">
                          <div className="flex items-center gap-3">
                            {/* eslint-disable-next-line @next/next/no-img-element -- local data URL preview */}
                            <img
                              src={signatureByStop[stopIndex].dataUrl}
                              alt="Captured signature"
                              className="w-16 h-10 object-contain bg-white rounded-lg border border-green-200 shrink-0"
                            />
                            <div className="flex-1 min-w-0">
                              <p className="text-xs font-bold text-green-700">Signature captured</p>
                              <p className="text-[10px] text-green-600">Will be saved when you confirm delivery</p>
                            </div>
                            <button
                              type="button"
                              onClick={() => setSignaturePadOpenFor(stopIndex)}
                              className="text-xs font-semibold text-green-700 underline shrink-0"
                            >
                              Redo
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveSignature(stopIndex)}
                              className="text-xs font-semibold text-red-600 underline shrink-0"
                            >
                              Remove
                            </button>
                          </div>
                          {/* Optional name of the person who signed — only shown
                              once a signature exists, since a name with no
                              signature doesn't mean anything. Plain text, sent
                              alongside the signature key at Confirm time. */}
                          <input
                            type="text"
                            value={signerNameByStop[stopIndex] ?? ''}
                            onChange={(e) => {
                              const val = e.target.value.slice(0, 100)
                              setSignerNameByStop((prev) => ({ ...prev, [stopIndex]: val }))
                            }}
                            placeholder="Name of person who signed (optional)"
                            maxLength={100}
                            className="w-full mt-2.5 rounded-xl border border-green-200 bg-white px-3 py-2 text-xs text-gray-700 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-green-200"
                          />
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setSignaturePadOpenFor(stopIndex)}
                          className="w-full rounded-2xl py-3 text-sm font-semibold border border-gray-200 text-gray-600 flex items-center justify-center gap-2"
                        >
                          Add Signature (optional)
                        </button>
                      )}
                    </div>
                  )}

                  {/* Optional proof photos — BOTH pickup and dropoff, unlike
                      signature/signerName above which are dropoff-only. Same
                      staging pattern: captured/previewed locally, only
                      uploaded to S3 when the driver taps Confirm. */}
                  {isActive && !isDone && (stop.stopType === 'pickup' || stop.stopType === 'dropoff') && (
                    <div className="mb-3">
                      <label className="text-[10px] font-bold uppercase tracking-wide text-gray-400 mb-1 block">
                        Add photos (optional, up to {MAX_PHOTOS_PER_STOP})
                      </label>
                      {(photosByStop[stopIndex]?.length ?? 0) > 0 && (
                        <div className="flex gap-2 mb-2 flex-wrap">
                          {photosByStop[stopIndex].map((photo) => (
                            <div key={photo.localId} className="relative w-16 h-16 shrink-0">
                              {/* eslint-disable-next-line @next/next/no-img-element -- local object URL preview */}
                              <img
                                src={photo.dataUrl}
                                alt="Captured proof"
                                className="w-full h-full object-cover rounded-xl border border-gray-200"
                              />
                              <button
                                type="button"
                                onClick={() => handleRemovePhoto(stopIndex, photo.localId)}
                                className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-red-600 text-white flex items-center justify-center shadow-sm"
                                aria-label="Remove photo"
                              >
                                <X size={11} />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                      {(photosByStop[stopIndex]?.length ?? 0) < MAX_PHOTOS_PER_STOP && (
                        <label className="w-full rounded-2xl py-3 text-sm font-semibold border border-gray-200 text-gray-600 flex items-center justify-center gap-2 cursor-pointer">
                          <Camera size={16} />
                          Add Photo
                          <input
                            type="file"
                            accept="image/*"
                            capture="environment"
                            className="hidden"
                            onChange={(e) => {
                              const file = e.target.files?.[0]
                              handlePhotoCapture(stopIndex, file)
                              e.target.value = ''
                            }}
                          />
                        </label>
                      )}
                    </div>
                  )}

                  {/* CTA — only for the active, non-completed stop */}
                  {isActive && !isDone && (
                    <>
                      <button
                        onClick={() => handleStopComplete(stop, stopIndex)}
                        disabled={!canConfirm}
                        className="w-full rounded-2xl py-3.5 text-sm font-bold shadow-md active:scale-[0.98] transition-all flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
                        style={{
                          backgroundColor: stop.stopType === 'endpoint' ? '#7c3aed' : stop.stopType === 'pickup' ? '#16a34a' : '#2563eb',
                          color: '#fff',
                        }}
                      >
                        {completing ? <Spinner size="sm" /> : stopActionLabel(stop)}
                      </button>

                      {(stop.stopType === 'pickup' || stop.stopType === 'dropoff') && (
                        <button
                          onClick={() => {
                            setFailureReason('')
                            setFailedModal({ stopIndexes: [stopIndex], stops: [stop] })
                          }}
                          disabled={completing || submittingFailure}
                          className="w-full mt-2 rounded-2xl py-2.5 text-sm font-semibold border border-red-200 bg-white text-red-600 active:scale-[0.98] transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {stop.stopType === 'pickup' ? 'Failed Pickup' : 'Failed Dropoff'}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )
            })()
          ) : (
            /* ── ETA Timeline list ── */
            <div className="px-3 pt-2 pb-4">
              {/* Progress summary */}
              <div className="flex items-center justify-between mb-2 px-1">
                <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
                  {activeStopIndex} of {stops.length} done
                </span>
                <div className="flex items-center gap-3">
                  <div className="flex gap-1">
                    {stops.map((s, i) => (
                      <div
                        key={i}
                        className="w-1.5 h-1.5 rounded-full"
                        style={{
                          backgroundColor: i < activeStopIndex ? '#22c55e' : i === activeStopIndex ? '#2563eb' : '#e5e7eb',
                        }}
                      />
                    ))}
                  </div>
                  {/* Batch-select toggle — only worth showing when there's more
                      than one confirmable stop left (a single pending stop has
                      nothing to batch). */}
                  {stops.filter((s) => !s.completedAt && s.stopType !== 'endpoint').length > 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        setBatchMode((p) => !p)
                        setSelectedStopIndexes(new Set())
                      }}
                      className="text-[11px] font-bold uppercase tracking-wide px-2 py-1 rounded-full"
                      style={{
                        color: batchMode ? '#fff' : 'var(--accent)',
                        backgroundColor: batchMode ? 'var(--accent)' : 'var(--accent-dim)',
                      }}
                    >
                      {batchMode ? 'Cancel' : 'Select'}
                    </button>
                  )}
                </div>
              </div>

              {batchMode && (
                <p className="text-[11px] px-1 mb-2" style={{ color: 'var(--fg-3)' }}>
                  Tap stops sharing the same address to confirm or fail them together.
                </p>
              )}

              {/* Timeline rows */}
              <div className="relative">
                {stops.map((stop, i) => {
                  const isDone = !!stop.completedAt
                  const isActive = i === activeStopIndex
                  const isNext = !isDone && i > activeStopIndex
                  const eta = formatETA(stop.estimatedArrivalAt)
                  const isNew = newStopIds?.has(String(stop.bookingId))
                  const isSelectable = batchMode && !isDone && stop.stopType !== 'endpoint'
                  const isSelected = selectedStopIndexes.has(i)

                  const dotColor = isDone
                    ? '#22c55e'
                    : isActive
                      ? stop.stopType === 'endpoint' ? '#7c3aed' : '#2563eb'
                      : stop.stopType === 'endpoint' ? '#7c3aed' : stop.stopType === 'pickup' ? '#16a34a' : '#dc2626'

                  return (
                    <div key={i} className="relative flex gap-3 pb-1">
                      {/* Vertical line connecting stops */}
                      {i < stops.length - 1 && (
                        <div
                          className="absolute left-4 top-8 w-0.5 bottom-0"
                          style={{ backgroundColor: i < activeStopIndex ? '#22c55e' : '#e5e7eb', transform: 'translateX(-50%)' }}
                        />
                      )}

                      {/* Dot — replaced by a checkbox for selectable stops in batch mode */}
                      <div className="shrink-0 flex flex-col items-center pt-1" style={{ width: '32px' }}>
                        {isSelectable ? (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedStopIndexes((prev) => {
                                const next = new Set(prev)
                                if (next.has(i)) next.delete(i)
                                else next.add(i)
                                return next
                              })
                            }}
                            aria-pressed={isSelected}
                            aria-label={isSelected ? `Deselect stop ${i + 1}` : `Select stop ${i + 1}`}
                            className="w-8 h-8 rounded-full flex items-center justify-center font-bold shadow-sm border-2 transition-colors"
                            style={{
                              backgroundColor: isSelected ? 'var(--accent)' : '#fff',
                              borderColor: isSelected ? 'var(--accent)' : '#d1d5db',
                              color: isSelected ? '#fff' : 'transparent',
                            }}
                          >
                            ✓
                          </button>
                        ) : (
                          <div
                            className="w-8 h-8 rounded-full flex items-center justify-center text-white font-bold shadow-sm border-2"
                            style={{
                              backgroundColor: dotColor,
                              borderColor: isActive ? dotColor : 'transparent',
                              boxShadow: isActive ? `0 0 0 3px ${dotColor}33` : undefined,
                              fontSize: isDone ? '16px' : '12px',
                              opacity: batchMode ? 0.5 : 1,
                            }}
                          >
                            {isDone ? '✓' : stop.stopType === 'endpoint' ? 'E' : i + 1}
                          </div>
                        )}
                      </div>

                      {/* Row content — tappable: opens detail normally, toggles
                          selection in batch mode (only for selectable stops) */}
                      <button
                        type="button"
                        onClick={() => {
                          if (batchMode) {
                            if (!isSelectable) return
                            setSelectedStopIndexes((prev) => {
                              const next = new Set(prev)
                              if (next.has(i)) next.delete(i)
                              else next.add(i)
                              return next
                            })
                          } else {
                            setExpandedStopIndex(i)
                          }
                        }}
                        className="flex-1 flex items-start justify-between gap-2 py-1.5 min-w-0 text-left"
                        style={{ paddingBottom: i < stops.length - 1 ? '12px' : '4px', opacity: batchMode && !isSelectable ? 0.5 : 1 }}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span
                              className="text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded-full"
                              style={{
                                color: stop.stopType === 'endpoint' ? '#7c3aed' : stop.stopType === 'pickup' ? '#16a34a' : '#dc2626',
                                backgroundColor: stop.stopType === 'endpoint' ? '#ede9fe' : stop.stopType === 'pickup' ? '#f0fdf4' : '#fff1f2',
                              }}
                            >
                              {stop.stopType === 'endpoint' ? 'End' : stop.stopType === 'pickup' ? 'Pickup' : 'Drop-off'}
                            </span>
                            {isNew && <span className="text-[9px] font-bold text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded-full">NEW</span>}
                            {isActive && <span className="text-[9px] font-bold text-blue-700 bg-blue-100 px-1.5 py-0.5 rounded-full">Now</span>}
                          </div>
                          <p
                            className="text-xs font-semibold mt-0.5 truncate"
                            style={{ color: isDone ? '#9ca3af' : '#111827', textDecoration: isDone ? 'line-through' : 'none' }}
                          >
                            {stop.address}
                          </p>
                          {/* Tracking ID — distinguishes multiple orders at the
                              same address, so the driver can fail the right one. */}
                          {stop.trackingToken && (
                            <p className="text-[10px] font-bold text-gray-500 truncate tracking-wider">#{stop.trackingToken}</p>
                          )}
                          {stop.contactName && (
                            <p className="text-[10px] text-gray-400 truncate">{stop.contactName}</p>
                          )}
                        </div>
                        {/* ETA or done time */}
                        <div className="shrink-0 text-right">
                          {isDone ? (
                            <span className="text-[10px] text-green-600 font-semibold">Done</span>
                          ) : eta ? (
                            <span className={`text-[11px] font-bold ${isActive ? 'text-blue-600' : 'text-gray-500'}`}>{eta}</span>
                          ) : null}
                          {!batchMode && (
                            <svg width="12" height="12" viewBox="0 0 14 14" fill="none" className="mt-1 ml-auto">
                              <path d="M5 2l5 5-5 5" stroke="#d1d5db" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                            </svg>
                          )}
                        </div>
                      </button>
                    </div>
                  )
                })}
              </div>

              {/* Batch action bar — appears once at least one stop is selected */}
              {batchMode && selectedStopIndexes.size > 0 && (
                <div className="sticky bottom-0 left-0 right-0 mt-3 -mx-3 px-3 pt-3 pb-1 bg-white border-t border-border flex items-center gap-2">
                  <span className="text-xs font-semibold shrink-0" style={{ color: 'var(--fg-2)' }}>
                    {selectedStopIndexes.size} selected
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const idxs = [...selectedStopIndexes].sort((a, b) => a - b)
                      setFailureReason('')
                      setFailedModal({ stopIndexes: idxs, stops: idxs.map((i) => stops[i]) })
                    }}
                    disabled={batchSubmitting}
                    className="flex-1 rounded-2xl py-2.5 text-sm font-bold border border-red-200 bg-white text-red-600 active:scale-[0.98] transition-all disabled:opacity-40"
                  >
                    Fail Selected
                  </button>
                  <button
                    type="button"
                    onClick={handleBatchStopComplete}
                    disabled={batchSubmitting}
                    className="flex-1 rounded-2xl py-2.5 text-sm font-bold text-white active:scale-[0.98] transition-all disabled:opacity-40 flex items-center justify-center gap-2"
                    style={{ backgroundColor: 'var(--accent)' }}
                  >
                    {batchSubmitting ? <Spinner size="sm" /> : `Confirm ${selectedStopIndexes.size}`}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Failed-stop reason modal — shared by single-stop and batch fail */}
      {failedModal && (
        <div className="fixed inset-0 z-100 flex items-end sm:items-center justify-center bg-black/50 p-0 sm:p-4">
          <div className="w-full sm:max-w-md bg-white rounded-t-2xl sm:rounded-2xl shadow-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-border flex items-center justify-between">
              <h3 className="text-base font-bold" style={{ color: 'var(--fg-1)' }}>
                {failedModal.stops.length > 1
                  ? `Mark ${failedModal.stops.length} stops failed`
                  : failedModal.stops[0].stopType === 'pickup' ? 'Mark pickup failed' : 'Mark dropoff failed'}
              </h3>
              <button
                onClick={() => { setFailedModal(null); setFailureReason('') }}
                disabled={submittingFailure}
                className="w-8 h-8 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-500"
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <div className="px-5 py-4 space-y-3">
              {failedModal.stops.length > 1 ? (
                <ul className="text-xs space-y-1" style={{ color: 'var(--fg-3)' }}>
                  {failedModal.stops.map((s, i) => (
                    <li key={i}>
                      <span className="font-semibold" style={{ color: 'var(--fg-2)' }}>
                        {s.stopType === 'pickup' ? 'Pickup' : 'Drop-off'}:
                      </span>{' '}
                      {s.address}
                      {/* Tracking ID is the confirmation that this is the right
                          order — addresses alone are ambiguous when several
                          bookings share one pickup point. */}
                      {s.trackingToken && (
                        <span className="font-bold tracking-wider" style={{ color: 'var(--fg-2)' }}> · #{s.trackingToken}</span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="text-xs" style={{ color: 'var(--fg-3)' }}>
                  <p>{failedModal.stops[0].address}</p>
                  {failedModal.stops[0].trackingToken && (
                    <p className="font-bold tracking-wider mt-0.5" style={{ color: 'var(--fg-2)' }}>
                      #{failedModal.stops[0].trackingToken}
                    </p>
                  )}
                </div>
              )}
              <div>
                <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--fg-2)' }}>
                  Reason <span className="text-red-500">*</span>
                </label>
                <textarea
                  value={failureReason}
                  onChange={(e) => setFailureReason(e.target.value.slice(0, 500))}
                  placeholder="E.g. recipient not available, wrong address, package damaged…"
                  rows={4}
                  maxLength={500}
                  disabled={submittingFailure}
                  className="w-full rounded-lg border border-border px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-red-400"
                  style={{ color: 'var(--fg-1)' }}
                />
                <p className="text-[11px] mt-1" style={{ color: 'var(--fg-3)' }}>
                  {failureReason.length}/500 — admin will see this and can re-assign the
                  {failedModal.stops.length > 1 ? ' bookings.' : ' booking.'}
                </p>
              </div>
            </div>
            <div className="px-5 py-3 border-t border-border flex gap-2 bg-slate-50">
              <button
                onClick={() => { setFailedModal(null); setFailureReason('') }}
                disabled={submittingFailure}
                className="flex-1 rounded-xl py-2.5 text-sm font-semibold border border-border bg-white hover:bg-slate-50 disabled:opacity-40"
                style={{ color: 'var(--fg-2)' }}
              >
                Cancel
              </button>
              <button
                onClick={handleStopFailed}
                disabled={submittingFailure || !failureReason.trim()}
                className="flex-1 rounded-xl py-2.5 text-sm font-bold bg-red-600 text-white hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                {submittingFailure ? <Spinner size="sm" /> : 'Confirm Failure'}
              </button>
            </div>
          </div>
        </div>
      )}

      {signaturePadOpenFor !== null && (
        <SignaturePad
          onCancel={() => setSignaturePadOpenFor(null)}
          onConfirm={(dataUrl) => handleSignatureConfirm(signaturePadOpenFor, dataUrl)}
        />
      )}

      {/* Invisible helpers */}
      <VoiceGuide ref={voiceRef} />
      {driverId && (
        <RouteUpdater driverId={driverId} onRouteUpdate={handleRouteUpdate} />
      )}
    </div>
  )
}

