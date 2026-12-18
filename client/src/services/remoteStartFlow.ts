import type { TaskStartOutcome, TaskStartRequestOutcome } from './taskStartService';

export interface RemoteStartFlow {
  requestId?: string;
  preflight: () => Promise<readonly unknown[]>;
  permissionRequired: () => Promise<boolean>;
  claim: (requestId: string) => Promise<boolean>;
  start: () => Promise<TaskStartOutcome>;
}

/**
 * Run the remote-start checks in order and only enter the side-effecting start
 * after a one-time execution claim succeeds. A switch/rebind or expiry during
 * the asynchronous preflight/ permission checks therefore cancels before any
 * pre-action or task submission.
 */
export async function runRemoteStartFlow(flow: RemoteStartFlow): Promise<TaskStartRequestOutcome> {
  let issues: readonly unknown[];
  try {
    issues = await flow.preflight();
  } catch {
    return { status: 'failed', reason: 'start' };
  }
  if (issues.length > 0) return { status: 'failed', reason: 'preflight' };

  let permissionRequired: boolean;
  try {
    permissionRequired = await flow.permissionRequired();
  } catch {
    return { status: 'failed', reason: 'start' };
  }
  if (permissionRequired) return { status: 'failed', reason: 'permission' };

  if (flow.requestId) {
    const allowed = await flow.claim(flow.requestId).catch(() => false);
    if (!allowed) return { status: 'cancelled' };
  }

  const outcome = await flow.start();
  if (outcome === 'started') return { status: 'started' };
  if (outcome === 'cancelled') return { status: 'cancelled' };
  return { status: 'failed', reason: 'start' };
}
