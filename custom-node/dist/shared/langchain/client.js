"use strict";
/* eslint-disable @n8n/community-nodes/require-node-api-error */
/**
 * GovernanceClient — TypeScript port of openbox_langgraph/client.py.
 *
 * The Python SDK constructs its own httpx session; here we delegate to
 * openboxRequest() so requests are visible in n8n's execution UI and the
 * credential's signed headers are applied automatically.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.GovernanceClient = void 0;
const openbox_client_1 = require("../openbox-client");
/**
 * Mirrors openbox_langgraph.types.to_server_event_type().
 *
 * The OpenBox Core API only accepts the Temporal SDK's canonical event
 * types (ActivityStarted, ActivityCompleted, WorkflowStarted, …).
 * LangChain-specific names (LLMStarted, ToolStarted, …) are SDK-internal
 * and must be translated before the request hits the wire.
 * The original name is preserved in `metadata.sdk_event_type` so the
 * dashboard can still distinguish LLM spans from generic activity spans.
 */
function toServerEventType(event) {
    const SDK_TO_SERVER = {
        LLMStarted: 'ActivityStarted',
        LLMCompleted: 'ActivityCompleted',
        ToolStarted: 'ActivityStarted',
        ToolCompleted: 'ActivityCompleted',
    };
    const serverType = SDK_TO_SERVER[event.event_type];
    if (!serverType)
        return event;
    return {
        ...event,
        event_type: serverType,
        // Preserve the SDK-level name so Core can group/tag accordingly.
        metadata: {
            ...(event.metadata ?? {}),
            sdk_event_type: event.event_type,
        },
    };
}
class GovernanceClient {
    traceId;
    timeoutMs;
    // Exposed so span_processor can use the same IExecuteFunctions instance
    // for posting hook-level ActivityStarted events (mirrors Python's hook_governance
    // referencing the same httpx client as the main governance client).
    executeFunctions;
    constructor(executeFunctions, traceId, timeoutMs) {
        this.executeFunctions = executeFunctions;
        this.traceId = traceId;
        this.timeoutMs = timeoutMs;
    }
    updateTraceId(traceId) {
        this.traceId = traceId;
    }
    /**
     * evaluate_event() — POST a governance event and return the verdict.
     * Returns null on soft (outage) failures — after openboxRequest's bounded
     * retries — when onApiError is "fail_open" (the default) so callers can
     * continue without governance rather than crashing the workflow, and logs
     * that at ERROR. When "fail_closed", the failure is rethrown instead of
     * silently degrading to ungoverned. A refusal, an auth/signing failure or a
     * missing verdict (GovernanceHardError) always propagates.
     */
    async evaluateEvent(event, onApiError = 'fail_open') {
        try {
            return await (0, openbox_client_1.openboxRequest)(this.executeFunctions, {
                method: 'POST',
                path: '/api/v1/governance/evaluate',
                body: toServerEventType(event),
                traceId: this.traceId,
                timeoutMs: this.timeoutMs,
            });
        }
        catch (err) {
            if (err instanceof openbox_client_1.SoftGovernanceError && onApiError !== 'fail_closed') {
                // A fail-open is never silent.
                this.executeFunctions.logger?.error(`OpenBox governance unavailable — ${event.event_type} allowed without policy evaluation (fail_open): ${err.message}`);
                return null;
            }
            throw err;
        }
    }
    /**
     * poll_approval() — POST HITL poll payload to Core.
     * Mirrors openbox_langgraph.client.GovernanceClient.poll_approval().
     */
    async pollApproval(workflowId, runId, activityId, approvalId, onApiError = 'fail_open') {
        // Core keys approval polls on (workflow_id, run_id, activity_id) and has
        // no poll-by-id; the approval id is checked against the answer instead
        // (see isDecisionForAnotherApproval). Sending the approval id in all
        // three fields, as this used to, matched no approval at all.
        void approvalId;
        const reqBody = { workflow_id: workflowId, run_id: runId, activity_id: activityId };
        try {
            const data = await (0, openbox_client_1.openboxRequest)(this.executeFunctions, {
                method: 'POST',
                path: '/api/v1/governance/approval',
                body: reqBody,
                traceId: this.traceId,
                timeoutMs: this.timeoutMs,
            });
            const expiration = data.approval_expiration_time ?? data.approvalExpirationTime;
            if (typeof expiration === 'string' && expiration.trim()) {
                const expiresAt = Date.parse(expiration);
                if (!Number.isNaN(expiresAt) && expiresAt < Date.now()) {
                    return { ...data, expired: true };
                }
            }
            return data;
        }
        catch (err) {
            if (err instanceof openbox_client_1.SoftGovernanceError && onApiError !== 'fail_closed')
                return null;
            throw err;
        }
    }
}
exports.GovernanceClient = GovernanceClient;
