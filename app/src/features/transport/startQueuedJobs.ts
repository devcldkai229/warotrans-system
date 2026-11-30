import { enqueueJob } from '../../shared/api/executionApi';

export interface JobStartResult { jobId: string; jobNo: string; robot: string | null; error: string | null }

/**
 * Start of a request, as on the web: the first planned trip goes into the robot queue (the request is QUEUED) and the
 * dispatcher gives it to the best free robot on the request's map (the request becomes IN_PROGRESS). With no robot free
 * it waits instead of failing; the request's other trips join the queue by themselves. Only the first trip is sent.
 */
export async function startQueuedJobs(jobs: { jobId: string; jobNo: string }[], enqueue: typeof enqueueJob = enqueueJob): Promise<JobStartResult[]> {
  const first = jobs[0];
  if (!first) return [];
  try {
    const queued = await enqueue(first.jobId);
    const code = queued?.contextValues?.assignedRobotCode;
    return [{ jobId: first.jobId, jobNo: first.jobNo, robot: typeof code === 'string' && code !== 'Unassigned' ? code : null, error: null }];
  } catch (error) {
    return [{ jobId: first.jobId, jobNo: first.jobNo, robot: null, error: error instanceof Error ? error.message : 'The job could not be queued.' }];
  }
}
