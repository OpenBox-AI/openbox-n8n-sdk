import { describe, expect, it, vi } from 'vitest';

import { mergeConfig } from '../shared/langchain/config';
import { pollApprovalOrHalt } from '../shared/langchain/hitl';

function makeMiddleware(pollApproval: ReturnType<typeof vi.fn>) {
  return {
    _config: mergeConfig({ hitl: { pollIntervalMs: 1, timeoutMs: 200 } }),
    _client: { pollApproval },
  };
}

describe('pollApprovalOrHalt — require_approval must actually wait', () => {
  it('keeps polling on a pending response with no arm/verdict/action, instead of treating it as allow', async () => {
    const pollApproval = vi
      .fn()
      // Two "still pending" responses — no verdict field at all, just an id.
      .mockResolvedValueOnce({ id: 'appr-1', expired: false })
      .mockResolvedValueOnce({ id: 'appr-1', expired: false })
      // Then a human approves.
      .mockResolvedValueOnce({ id: 'appr-1', arm: 'allow' });
    const mw = makeMiddleware(pollApproval);

    await expect(
      pollApprovalOrHalt(mw as never, { workflowId: 'wf-1', runId: 'run-1' }, 'act-1', 'search'),
    ).resolves.toBeUndefined();

    // Must have actually polled three times, not returned on the first tick.
    expect(pollApproval).toHaveBeenCalledTimes(3);
  });

  it('rejects when a human rejects (block/halt), not before', async () => {
    const pollApproval = vi
      .fn()
      .mockResolvedValueOnce({ id: 'appr-1', expired: false })
      .mockResolvedValueOnce({ id: 'appr-1', arm: 'block', reason: 'no' });
    const mw = makeMiddleware(pollApproval);

    await expect(
      pollApprovalOrHalt(mw as never, { workflowId: 'wf-1', runId: 'run-1' }, 'act-1', 'search'),
    ).rejects.toThrow(/rejected/i);
    expect(pollApproval).toHaveBeenCalledTimes(2);
  });

  it('still resolves immediately when Core sends an explicit allow verdict on the first poll', async () => {
    const pollApproval = vi.fn().mockResolvedValueOnce({ id: 'appr-1', arm: 'allow' });
    const mw = makeMiddleware(pollApproval);

    await expect(
      pollApprovalOrHalt(mw as never, { workflowId: 'wf-1', runId: 'run-1' }, 'act-1', 'search'),
    ).resolves.toBeUndefined();
    expect(pollApproval).toHaveBeenCalledTimes(1);
  });

  it('times out if the approval never resolves', async () => {
    const pollApproval = vi.fn().mockResolvedValue({ id: 'appr-1', expired: false });
    const mw = makeMiddleware(pollApproval);

    await expect(
      pollApprovalOrHalt(mw as never, { workflowId: 'wf-1', runId: 'run-1' }, 'act-1', 'search'),
    ).rejects.toThrow(/timed out/i);
  });
});

const TURN = { workflowId: 'wf-1', runId: 'run-1' };

describe('pollApprovalOrHalt — decision rules (as the base SDKs)', () => {
  it('treats an unknown or blank decision as still pending, never as an approval', async () => {
    const pollApproval = vi
      .fn()
      .mockResolvedValueOnce({ id: 'appr-1', action: 'approved_maybe' })
      .mockResolvedValueOnce({ id: 'appr-1', verdict: 'APPROVE' })
      .mockResolvedValueOnce({ id: 'appr-1', action: '   ', verdict: 'monitor' })
      .mockResolvedValueOnce({ id: 'appr-1', verdict: 'block', reason: 'no' });
    await expect(pollApprovalOrHalt(makeMiddleware(pollApproval) as never, TURN, 'act-1', 'search'))
      .rejects.toThrow(/rejected: no/i);
    expect(pollApproval).toHaveBeenCalledTimes(4);
  });

  it('accepts an allow that arrives with the approval already past its expiry', async () => {
    const pollApproval = vi.fn().mockResolvedValueOnce({ id: 'appr-1', verdict: 'allow', expired: true });
    await expect(pollApprovalOrHalt(makeMiddleware(pollApproval) as never, TURN, 'act-1', 'search')).resolves.toBeUndefined();
  });

  it('reports a rejection past expiry as the rejection, and expiry only without a decision', async () => {
    const rejected = vi.fn().mockResolvedValueOnce({ id: 'appr-1', verdict: 'halt', reason: 'denied', expired: true });
    await expect(pollApprovalOrHalt(makeMiddleware(rejected) as never, TURN, 'act-1', 'search'))
      .rejects.toThrow(/rejected: denied/i);

    const expired = vi.fn().mockResolvedValueOnce({ id: 'appr-1', verdict: 'require_approval', expired: true });
    await expect(pollApprovalOrHalt(makeMiddleware(expired) as never, TURN, 'act-1', 'search'))
      .rejects.toThrow(/expired/i);
  });

  it('reads action before verdict', async () => {
    const pollApproval = vi.fn().mockResolvedValueOnce({ id: 'appr-1', action: 'halt', verdict: 'allow' });
    await expect(pollApprovalOrHalt(makeMiddleware(pollApproval) as never, TURN, 'act-1', 'search'))
      .rejects.toThrow(/rejected/i);
  });
});

describe('hook-level approval poll (a span that requires approval)', () => {
  /**
   * One HTTP call inside a governed activity. Core answers require_approval on
   * the started span, then the polls in `polls`, then allow.
   */
  async function governedCallAwaitingApproval(polls: Array<Record<string, unknown>>): Promise<{
    outcome: unknown;
    pollCount: number;
  }> {
    const { registerActivity, runWithActivity, setupSpanProcessorInstrumentation, unregisterActivity } =
      await import('../shared/langchain/span_processor');
    let pollCount = 0;
    let evaluated = 0;
    const httpRequest = vi.fn(async (options: { url: string }) => {
      if (options.url.endsWith('/governance/approval')) {
        const answer = polls[pollCount] ?? { verdict: 'allow' };
        pollCount += 1;
        return JSON.stringify(answer);
      }
      evaluated += 1;
      return JSON.stringify(evaluated === 1 ? { verdict: 'require_approval', approval_id: 'appr-1' } : { verdict: 'allow' });
    });
    setupSpanProcessorInstrumentation({ http: true });
    const activityId = `act-hook-${Math.random().toString(16).slice(2)}`;
    registerActivity(
      activityId,
      {
        source: 'workflow-telemetry', workflow_id: 'wf-h', run_id: 'run-h', workflow_type: 't', task_queue: 'n8n',
        session_id: undefined, event_type: 'ActivityStarted', activity_id: activityId, activity_type: 'search',
      },
      { getCredentials: async () => ({ apiKey: 'obx_test' }), getNode: () => ({ name: 'n' }), helpers: { httpRequest } } as never,
      'trace',
      { hitl: { enabled: true, pollIntervalMs: 1, timeoutMs: 2_000 }, onApiError: 'fail_open', logger: { warn() {} }, requestTimeoutMs: 1_000 },
    );
    let outcome: unknown;
    try {
      outcome = await runWithActivity(activityId, () => fetch('https://tool.example.test/search').then((r) => r.status));
    } catch (err) {
      outcome = err;
    } finally {
      await unregisterActivity(activityId);
    }
    return { outcome, pollCount };
  }

  it('keeps polling through an unknown decision and runs the call only once allowed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok', { status: 200 })));
    try {
      const { outcome, pollCount } = await governedCallAwaitingApproval([
        { approval_id: 'appr-1', action: 'approve-ish' },
        { approval_id: 'appr-1', verdict: 'allow', expired: true },
      ]);
      expect(outcome).toBe(200);
      expect(pollCount).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
