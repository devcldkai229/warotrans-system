import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '@/shared/api/client'
import type { Edge, Endpoint, Zone } from '@/shared/api/contracts'
import { getMapVersionDetail } from '@/shared/api/navigation'
import type { MapBounds } from '@/shared/lib/mapView'
import { mapDetailToGeometry } from '@/shared/map/mapVersionGeometry'
import type { MapCallout, MapMovement } from '@/shared/map/WarehouseMap'
import { MovementBuilderPanel } from './MovementBuilderPanel'
import { RequestSetupPanel } from './RequestSetupPanel'
import { applyFixedStops } from './fixedStops'
import { shelfLocations } from './labels'
import { buildComposerMapPreview } from './mapPreview'
import { submitTransportRequest } from './submitTransportRequest'
import { queueAndStart } from '../runOnRobot'
import { useAuth } from '@/features/auth/authContext'
import { PERMISSIONS } from '@/shared/auth/permissions'
import { mapsForWarehouse, useTransportRequestComposerData } from './useTransportRequestComposerData'
import type { ComposerPrefill } from './voucherPrefill'
import {
  draftIsDirty,
  emptyDraft,
  type MapPickTarget,
  type TransportRequestDraft,
} from './types'
import { t } from '@/shared/i18n'
export interface ComposerMapState {

  panel2Open: boolean
  focusEndpointIds: string[]
  movements: MapMovement[]
  callouts: MapCallout[]
  uiInset: number
  onEndpointClick?: (id: string) => void
  pickHint: string | null
  endpoints: Endpoint[]
  edges: Edge[]
  zones: Zone[]
  bounds: MapBounds | undefined
  occupancyImageUrl: string | null
}

interface TransportRequestComposerProps {
  onClose: () => void
  onSubmitted: (result: { id: string; requestCode: string }) => void
  onMapState: (state: ComposerMapState) => void
  onBanner?: (message: string | null) => void
  /** Opens with this draft instead of an empty one, e.g. from a stock voucher. */
  prefill?: ComposerPrefill | null
}

export function TransportRequestComposer({
  onClose,
  onSubmitted,
  onMapState,
  onBanner,
  prefill,
}: TransportRequestComposerProps) {
  const queryClient = useQueryClient()
  const mayOperate = useAuth().can(PERMISSIONS.jobOperate)
  const [draft, setDraft] = useState<TransportRequestDraft>(() => prefill?.draft ?? emptyDraft())
  const data = useTransportRequestComposerData({
    warehouseId: draft.warehouseId,
    mapVersionId: draft.mapVersionId,
    workflowId: draft.workflowId,
    extraContainers: prefill?.containers,
  })

  const [activeMovementId, setActiveMovementId] = useState<string | null>(null)
  const [mapPickTarget, setMapPickTarget] = useState<MapPickTarget>(null)
  const [submitting, setSubmitting] = useState(false)

  const showPanel2 = Boolean(draft.workflowId)

  // The workflow's own gate wins over whatever was picked or prefilled (INBOUND: From; OUTBOUND_RETRIEVAL: To).
  const { fixedPickupEndpointId, fixedDropoffEndpointId } = data
  useEffect(() => {
    setDraft((current) => {
      const movements = applyFixedStops(current.movements, fixedPickupEndpointId, fixedDropoffEndpointId)
      return movements === current.movements ? current : { ...current, movements }
    })
  }, [draft.movements, fixedPickupEndpointId, fixedDropoffEndpointId])

  // One warehouse / one published map: choose it, so the containers can be listed without a manual pick first.
  useEffect(() => {
    if (draft.warehouseId || data.warehouses.length !== 1) return
    const warehouseId = data.warehouses[0].id
    setDraft((current) => (current.warehouseId ? current : { ...current, warehouseId }))
  }, [data.warehouses, draft.warehouseId])
  useEffect(() => {
    if (!draft.warehouseId || draft.mapVersionId) return
    const maps = mapsForWarehouse(data, draft.warehouseId)
    if (maps.length !== 1) return
    setDraft((current) => (current.mapVersionId || current.warehouseId !== draft.warehouseId ? current : { ...current, mapVersionId: maps[0].id }))
  }, [data, draft.warehouseId, draft.mapVersionId])

  const mapMetaQuery = useQuery({
    queryKey: ['navigation', 'map-detail', draft.mapVersionId],
    queryFn: () => getMapVersionDetail(draft.mapVersionId),
    enabled: Boolean(draft.mapVersionId),
  })

  const composerGeometry = useMemo(() => mapDetailToGeometry(mapMetaQuery.data), [mapMetaQuery.data])

  const preview = useMemo(
    () => buildComposerMapPreview(draft, data.endpoints, activeMovementId),
    [draft, data.endpoints, activeMovementId],
  )

  const { storageLocations, endpoints, workflowKind } = data
  const handleEndpointClick = useCallback(
    (endpointId: string) => {
      if (!mapPickTarget || !activeMovementId) return
      const location = shelfLocations({ storageLocations, endpoints }).find((item) => item.endpointId === endpointId) ?? null
      // INBOUND / OUTBOUND / INTERNAL_RELOCATION move between storage locations: an endpoint that is not a shelf is not a
      // place to pick (as in the staff app); keep picking.
      if (workflowKind !== null && !location) return
      setDraft((current) => ({
        ...current,
        movements: current.movements.map((movement) => {
          if (movement.localId !== activeMovementId) return movement
          if (mapPickTarget === 'source') {
            return {
              ...movement,
              sourceEndpointId: endpointId,
              sourceStorageLocationId: location?.id ?? null,
              sourceLevelNo: location ? movement.sourceLevelNo ?? location.levelOptions[0] ?? 1 : null,
              sourceAutoFilled: false,
            }
          }
          return {
            ...movement,
            destinationEndpointId: endpointId,
            destinationStorageLocationId: location?.id ?? null,
            destinationLevelNo: location
              ? movement.destinationLevelNo ?? location.levelOptions[0] ?? 1
              : null,
          }
        }),
      }))
      setMapPickTarget(null)
    },
    // The memoized lists, never `data` itself: a new object every render made this callback new every render, and the
    // map state effect below re-ran and re-rendered without end (blank page).
    [mapPickTarget, activeMovementId, storageLocations, endpoints, workflowKind],
  )

  useLayoutEffect(() => {
    onMapState({
      panel2Open: showPanel2,
      focusEndpointIds: preview.focusEndpointIds,
      movements: preview.movements,
      callouts: preview.callouts,
      uiInset: showPanel2 ? 500 : 0,
      onEndpointClick: mapPickTarget ? handleEndpointClick : undefined,
      pickHint: mapPickTarget
        ? data.workflowKind !== null
          ? t('Click a shelf on the map to set {mapPickTarget}', { mapPickTarget })
          : t('Click an endpoint on the map to set {mapPickTarget}', { mapPickTarget })
        : null,
      endpoints: data.endpoints.length ? data.endpoints : composerGeometry.endpoints,
      edges: composerGeometry.edges,
      zones: composerGeometry.zones,
      bounds: composerGeometry.bounds,
      occupancyImageUrl: composerGeometry.occupancyImageUrl,
    })
  }, [
    preview,
    showPanel2,
    mapPickTarget,
    handleEndpointClick,
    onMapState,
    data.endpoints,
    data.workflowKind,
    composerGeometry,
  ])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      if (mapPickTarget) {
        event.stopPropagation()
        setMapPickTarget(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [mapPickTarget])

  function requestClose() {
    if (draftIsDirty(draft) && !window.confirm(t('Discard this transport request draft?'))) return
    onClose()
  }

  async function handleSubmit() {
    setSubmitting(true)
    try {
      const staffInputTypes = Object.fromEntries(
        data.staffInputFields.map((field) => [field.key, field.dataType]),
      )
      const result = await submitTransportRequest(draft, staffInputTypes)
      // A new request goes straight to the robot queue (QUEUED, then IN_PROGRESS once a robot takes it). It stays
      // SUBMITTED only when it cannot be queued (planning refused, or the creator may not run Jobs); "Run on robot"
      // then queues it by hand.
      let queueError: string | null = null
      if (mayOperate) {
        try {
          await queueAndStart(result.id)
        } catch (error) {
          queueError = error instanceof Error ? error.message : t('Create failed')
        }
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['transport-requests'] }),
        queryClient.invalidateQueries({ queryKey: ['jobs'] }),
      ])
      onBanner?.(
        queueError
          ? t('Created {requestCode}, but it could not be queued: {error}', { requestCode: result.requestCode, error: queueError })
          : mayOperate
            ? t('Created {requestCode}: its first trip waits for a free robot', { requestCode: result.requestCode })
            : t('Created {requestCode}', { requestCode: result.requestCode }),
      )
      onSubmitted({ id: result.id, requestCode: result.requestCode })
    } catch (error) {
      const message =
        error instanceof ApiError
          ? error.errors[0]?.message || error.message || error.code || t('Create failed')
          : error instanceof Error
            ? error.message
            : t('Create failed')
      onBanner?.(message)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
      <RequestSetupPanel
        data={data}
        draft={draft}
        onChange={setDraft}
        onBackToList={requestClose}
        onClose={requestClose}
      />
      {showPanel2 ? (
        <MovementBuilderPanel
          data={data}
          draft={draft}
          activeMovementId={activeMovementId}
          mapPickTarget={mapPickTarget}
          submitting={submitting}
          onChange={setDraft}
          onActiveMovementId={setActiveMovementId}
          onMapPickTarget={setMapPickTarget}
          onSubmit={() => void handleSubmit()}
        />
      ) : null}
    </>
  )
}
