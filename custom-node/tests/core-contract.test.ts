/**
 * Core's error contract on the node's requests (as in openbox-sdk-ts 2.2.0):
 * - a refusal (HTTP 401/402/403, or `refusal: true` on any status) always
 *   blocks, whatever On API Error says, and is never retried;
 * - a 2xx evaluate answer that is not a known verdict blocks too;
 * - an outage (timeout, network error, 5xx) is retried a bounded number of
 *   times with one Idempotency-Key / X-Request-ID, then On API Error applies,
 *   and a fail-open is logged at ERROR.
 */
import { describe, expect, it, vi } from 'vitest';

import { GovernanceClient } from '../shared/langchain/client';
import {
  EVALUATE_MAX_ATTEMPTS,
  GovernanceAuthError,
  GovernanceContractError,
  GovernanceHardError,
  GovernanceRefusalError,
  SoftGovernanceError,
  findGovernanceHardError,
  openboxRequest,
} from '../shared/openbox-client';

type Answer = { statusCode: number; body: string } | Error;

/** An n8n context whose httpRequest returns the scripted answers in order (the last one repeats). */
function core(answers: Answer[], credentials: Record<string, unknown> = {}) {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const httpRequest = vi.fn(async (options: { url: string; headers: Record<string, string> }) => {
    requests.push({ url: options.url, headers: options.headers });
    const answer = answers[Math.min(requests.length - 1, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const ctx = {
    getCredentials: async () => ({ openboxUrl: 'https://core.example.test', apiKey: 'obx_test_contract', ...credentials }),
    getNode: () => ({ name: 'OpenBox Agent' }),
    helpers: { httpRequest },
    logger,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { ctx: ctx as any, requests, logger };
}

const ok = (body: unknown): Answer => ({ statusCode: 200, body: JSON.stringify(body) });
const status = (statusCode: number, body: unknown = {}): Answer => ({
  statusCode,
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const EVENT = { event_type: 'ToolStarted' } as never;

describe('a Core refusal always blocks and is never retried', () => {
  it('402 under fail_open throws a GovernanceRefusalError carrying Core\'s fields', async () => {
    const { ctx, requests, logger } = core([
      status(402, {
        message: 'Monthly evaluation limit reached',
        refusal_reason: 'EVALUATION_CAP_REACHED',
        upgrade_url: 'https://dashboard.openbox.ai/billing',
      }),
    ]);
    const err = await new GovernanceClient(ctx, 't').evaluateEvent(EVENT, 'fail_open').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GovernanceRefusalError);
    expect(err).toBeInstanceOf(GovernanceHardError);
    expect(err).toMatchObject({
      httpStatus: 402,
      refusalReason: 'EVALUATION_CAP_REACHED',
      upgradeUrl: 'https://dashboard.openbox.ai/billing',
      coreMessage: 'Monthly evaluation limit reached',
    });
    expect((err as Error).message).toMatch(/refused the request \(HTTP 402, EVALUATION_CAP_REACHED\).*Upgrade: https/);
    expect(requests).toHaveLength(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/not retried/));
  });

  it('a 402 with a non-JSON body still refuses on the status', async () => {
    const { ctx, requests } = core([status(402, '<html>Payment Required</html>')]);
    await expect(new GovernanceClient(ctx, 't').evaluateEvent(EVENT, 'fail_open')).rejects.toMatchObject({
      httpStatus: 402,
      coreMessage: 'HTTP 402',
    });
    expect(requests).toHaveLength(1);
  });

  it.each([
    ['a 200', 200],
    ['a 503', 503],
  ])('refusal: true on %s refuses, without a retry', async (_label, code) => {
    const { ctx, requests } = core([status(code, { refusal: true, verdict: 'allow', message: 'licence invalid' })]);
    await expect(new GovernanceClient(ctx, 't').evaluateEvent(EVENT, 'fail_open')).rejects.toBeInstanceOf(
      GovernanceRefusalError,
    );
    expect(requests).toHaveLength(1);
  });

  it('a refusal on the approval poll is not laundered into "still pending"', async () => {
    const { ctx } = core([status(402, { message: 'cap' })]);
    await expect(new GovernanceClient(ctx, 't').pollApproval('wf', 'run', 'act', undefined, 'fail_open'))
      .rejects.toBeInstanceOf(GovernanceRefusalError);
  });

  it('401/403 keep throwing GovernanceAuthError, with Core\'s message', async () => {
    const { ctx, requests } = core([status(403, { message: 'agent disabled' })]);
    const err = await new GovernanceClient(ctx, 't').evaluateEvent(EVENT, 'fail_open').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GovernanceAuthError);
    expect((err as GovernanceAuthError).statusCode).toBe(403);
    expect((err as Error).message).toMatch(/agent disabled/);
    expect(requests).toHaveLength(1);
  });

  it('is still found behind an LLM client\'s wrapper error', async () => {
    const { ctx } = core([status(402)]);
    const err = await new GovernanceClient(ctx, 't').evaluateEvent(EVENT, 'fail_open').catch((e: unknown) => e);
    expect(findGovernanceHardError(Object.assign(new Error('Connection error.'), { cause: err }))).toBe(err);
  });
});

describe('a 2xx evaluate answer without a known verdict blocks', () => {
  it.each([
    ['an empty object', ok({})],
    ['an unknown verdict name', ok({ verdict: 'permit' })],
    ['an array', ok([])],
    ['a body that is not JSON', status(200, '<html>login</html>')],
    ['an empty body', status(200, '')],
  ])('%s, under fail_open, throws a GovernanceContractError and logs at ERROR', async (_label, answer) => {
    const { ctx, requests, logger } = core([answer]);
    await expect(new GovernanceClient(ctx, 't').evaluateEvent(EVENT, 'fail_open')).rejects.toBeInstanceOf(
      GovernanceContractError,
    );
    expect(requests).toHaveLength(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/no known verdict/));
  });

  it('accepts every decision name Core sends, in verdict or (v1.0) action', async () => {
    for (const body of [{ verdict: 'allow' }, { verdict: 'REQUIRE-APPROVAL' }, { verdict: '', action: 'continue' }, { action: 'stop' }]) {
      const { ctx } = core([ok(body)]);
      await expect(new GovernanceClient(ctx, 't').evaluateEvent(EVENT, 'fail_open')).resolves.toEqual(body);
    }
  });

  it('applies only to evaluate: an approval poll may carry no decision yet', async () => {
    const { ctx } = core([ok({ id: 'appr-1' })]);
    await expect(new GovernanceClient(ctx, 't').pollApproval('wf', 'run', 'act')).resolves.toMatchObject({ id: 'appr-1' });
  });
});

describe('evaluate outages are retried, then On API Error applies', () => {
  it('retries a 5xx and a network error, with one X-Request-ID and Idempotency-Key, freshly signed', async () => {
    const agentPrivateKey = Buffer.alloc(32, 7).toString('base64');
    const { ctx, requests } = core(
      [status(503, { message: 'overloaded' }), new Error('socket hang up'), ok({ verdict: 'block', reason: 'no' })],
      { agentDid: 'did:aip:00000000-0000-4000-8000-000000000000', agentPrivateKey },
    );
    await expect(openboxRequest(ctx, { method: 'POST', path: '/api/v1/governance/evaluate', body: { a: 1 } }))
      .resolves.toEqual({ verdict: 'block', reason: 'no' });
    expect(requests).toHaveLength(3);
    const ids = requests.map((r) => r.headers['X-Request-ID']);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(requests.every((r) => r.headers['Idempotency-Key'] === ids[0])).toBe(true);
    // A replayed nonce is rejected by Core, so every attempt is signed again.
    expect(new Set(requests.map((r) => r.headers['X-OpenBox-Agent-Nonce'])).size).toBe(3);

    // A new evaluation gets a new id.
    const next = core([ok({ verdict: 'allow' })]);
    await openboxRequest(next.ctx, { method: 'POST', path: '/api/v1/governance/evaluate', body: {} });
    expect(next.requests[0].headers['X-Request-ID']).not.toBe(ids[0]);
  });

  it(`gives up after ${EVALUATE_MAX_ATTEMPTS} attempts: fail_open allows and logs at ERROR, fail_closed throws`, async () => {
    const open = core([status(502)]);
    await expect(new GovernanceClient(open.ctx, 't').evaluateEvent(EVENT, 'fail_open')).resolves.toBeNull();
    expect(open.requests).toHaveLength(EVALUATE_MAX_ATTEMPTS);
    expect(open.logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/ToolStarted allowed without policy evaluation \(fail_open\): Governance API error: HTTP 502/),
    );

    const closed = core([status(502)]);
    await expect(new GovernanceClient(closed.ctx, 't').evaluateEvent(EVENT, 'fail_closed')).rejects.toBeInstanceOf(
      SoftGovernanceError,
    );
    expect(closed.requests).toHaveLength(EVALUATE_MAX_ATTEMPTS);
  });

  it('retries only while the request timeout leaves room for it', async () => {
    // 300 ms budget: the first retry needs more than 2 × 200 ms.
    const { ctx, requests } = core([status(503)]);
    await expect(
      openboxRequest(ctx, { method: 'POST', path: '/api/v1/governance/evaluate', body: {}, timeoutMs: 300 }),
    ).rejects.toBeInstanceOf(SoftGovernanceError);
    expect(requests).toHaveLength(1);
  });

  it('does not retry another 4xx, which follows On API Error', async () => {
    const { ctx, requests } = core([status(400, { message: 'invalid event_type' })]);
    await expect(new GovernanceClient(ctx, 't').evaluateEvent(EVENT, 'fail_open')).resolves.toBeNull();
    expect(requests).toHaveLength(1);
  });

  it('does not retry approval polls (a failed poll is simply polled again)', async () => {
    const { ctx, requests } = core([status(503)]);
    await expect(new GovernanceClient(ctx, 't').pollApproval('wf', 'run', 'act', undefined, 'fail_open')).resolves.toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0].headers['X-Request-ID']).toBeUndefined();
  });
});

describe('a refusal on a hook span blocks the governed call', () => {
  it('is not swallowed by the span path, whatever On API Error says', async () => {
    const { registerActivity, runWithActivity, setupSpanProcessorInstrumentation, unregisterActivity } =
      await import('../shared/langchain/span_processor');
    const toolCall = vi.fn(async () => new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', toolCall);
    try {
      setupSpanProcessorInstrumentation({ http: true });
      const { ctx } = core([status(402, { message: 'cap reached' })]);
      registerActivity(
        'act-refused',
        {
          source: 'workflow-telemetry', workflow_id: 'wf-r', run_id: 'run-r', workflow_type: 't', task_queue: 'n8n',
          session_id: undefined, event_type: 'ActivityStarted', activity_id: 'act-refused', activity_type: 'search',
        },
        ctx,
        'trace',
        { hitl: { enabled: true, pollIntervalMs: 1, timeoutMs: 100 }, onApiError: 'fail_open', logger: { warn() {} }, requestTimeoutMs: 1_000 },
      );
      try {
        await expect(runWithActivity('act-refused', () => fetch('https://tool.example.test/search')))
          .rejects.toBeInstanceOf(GovernanceRefusalError);
        // Refused at the started span: the call itself never went out.
        expect(toolCall).not.toHaveBeenCalled();
      } finally {
        await unregisterActivity('act-refused');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
