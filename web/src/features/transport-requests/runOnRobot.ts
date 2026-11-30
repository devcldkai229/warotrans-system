import { enqueueJob } from '@/shared/api/jobs'
import { createTransportRequest, getTransportRequest, queueTransportRequest } from '@/shared/api/transportRequests'
import { t } from '@/shared/i18n'
/**
 * Start of a SUBMITTED request: plan its trips (the request becomes QUEUED), then put the first trip in the robot
 * queue. The dispatcher gives it to the best free robot on the request's map (the request becomes IN_PROGRESS); with
 * no robot free it waits in the queue instead of failing. The other trips follow by themselves. Returns the first
 * Job id (for the live view).
 */
export async function queueAndStart(transportRequestId: string): Promise<string> {
  const queued = await queueTransportRequest(transportRequestId)
  const first = queued.jobs[0]
  if (!first) throw new Error(t('The request was queued but no job was planned.'))
  await enqueueJob(first.jobId)
  return first.jobId
}

/**
 * Demo replay: submit a copy of a finished request (same workflow, map, containers and routes), then run it.
 * Fails with the backend's message when the map is no longer PUBLISHED or a container is busy elsewhere.
 */
export async function runAgain(transportRequestId: string): Promise<{ jobId: string; requestCode: string }> {
  const source = await getTransportRequest(transportRequestId)
  const created = await createTransportRequest({
    warehouseId: source.warehouseId,
    mapVersionId: source.mapVersionId,
    workflowId: source.workflowId,
    workflowInputs: source.workflowInputs ?? {},
    note: t('Replay of {requestCode}', { requestCode: source.requestCode }),
    details: source.details.map((d) => ({
      sequenceNo: d.sequenceNo,
      containerId: d.containerId,
      sourceStorageLocationId: d.sourceStorageLocationId,
      sourceEndpointId: d.sourceEndpointId,
      sourceLevelNo: d.sourceLevelNo,
      destinationStorageLocationId: d.destinationStorageLocationId,
      destinationEndpointId: d.destinationEndpointId,
      destinationLevelNo: d.destinationLevelNo,
    })),
  })
  const jobId = await queueAndStart(created.id)
  return { jobId, requestCode: created.requestCode }
}
