import type { OpenBoxLangChainMiddleware } from './middleware';
import type { Turn } from './hooks';
import {
  GovernanceHaltError,
  approvalDecision,
  formatActivityRejectedMessage,
  isDecisionForAnotherApproval,
  patchFrom,
  withPatchHint,
} from './verdict';

const _timersMod = 'timers';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { setTimeout: _setTimeout } = require(_timersMod) as typeof import('timers');

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => _setTimeout(resolve, ms));
}

export async function pollApprovalOrHalt(
  mw: OpenBoxLangChainMiddleware,
  turn: Turn,
  activityId: string,
  activityType: string,
  approvalId?: string,
): Promise<void> {
  if (!mw._config.hitl.enabled) {
    throw new GovernanceHaltError(`Approval required for activity ${activityType}`);
  }

  const timeoutMs = mw._config.hitl.timeoutMs;
  const startedAt = Date.now();
  while (timeoutMs == null || Date.now() - startedAt <= timeoutMs) {
    const response = await mw._client.pollApproval(
      turn.workflowId,
      turn.runId,
      activityId,
      approvalId,
      mw._config.onApiError,
    );
    if (response == null) {
      await sleep(mw._config.hitl.pollIntervalMs);
      continue;
    }

    // A missing, blank or unknown decision means Core has not recorded a
    // human decision yet (still pending) — never "allow". verdictFromString's
    // lenient default suits the evaluate response, not a human approval: an
    // unknown action would otherwise approve on the first poll.
    const verdict = approvalDecision(response);
    const final = verdict === 'allow' || verdict === 'block' || verdict === 'halt';

    // A final decision for another approval of this activity is never acted
    // on: failing safe beats approving what a human rejected.
    if (final && isDecisionForAnotherApproval(response, approvalId)) {
      throw new GovernanceHaltError(
        `OpenBox returned the decision for approval ${String(response.approval_id ?? response.id)} instead of ${approvalId}`,
      );
    }

    // A decision wins over expiry: an approval decided as its window closed
    // is still that decision (the base SDKs check allow before expired).
    if (verdict === 'allow') return;
    if (verdict === 'block' || verdict === 'halt') {
      // A rejection stays terminal; the directive is still carried in the
      // message for whoever reads the trail.
      throw new GovernanceHaltError(
        withPatchHint(formatActivityRejectedMessage(response.reason), patchFrom(response)),
      );
    }
    if (response.expired) {
      throw new GovernanceHaltError(
        `Approval expired for activity ${activityType} (workflow_id=${turn.workflowId}, run_id=${turn.runId}, activity_id=${activityId})`,
      );
    }

    await sleep(mw._config.hitl.pollIntervalMs);
  }

  throw new GovernanceHaltError(
    `Approval timed out for activity ${activityType} (workflow_id=${turn.workflowId}, run_id=${turn.runId}, activity_id=${activityId})`,
  );
}
