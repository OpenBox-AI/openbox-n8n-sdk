"use strict";
/**
 * Verdict enforcement — TypeScript port of openbox_langgraph/verdict_handler.py.
 *
 * enforce_verdict() maps governance verdict arms to exceptions. The Python SDK
 * also has GovernanceBlockedError for OTel hook-level blocks; we include it
 * here for structural completeness even though n8n skips the OTel layer.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.GuardrailsValidationError = exports.GovernanceBlockedError = exports.GovernanceHaltError = void 0;
exports.patchFrom = patchFrom;
exports.withPatchHint = withPatchHint;
exports.unwrapGovernanceError = unwrapGovernanceError;
exports.formatActivityRejectedMessage = formatActivityRejectedMessage;
exports.awaitedApprovalId = awaitedApprovalId;
exports.isDecisionForAnotherApproval = isDecisionForAnotherApproval;
exports.enforceVerdict = enforceVerdict;
exports.isKnownDecision = isKnownDecision;
exports.approvalDecision = approvalDecision;
exports.verdictFromString = verdictFromString;
class GovernanceHaltError extends Error {
    constructor(message) {
        super(message);
        this.name = 'GovernanceHaltError';
    }
}
exports.GovernanceHaltError = GovernanceHaltError;
class GovernanceBlockedError extends Error {
    verdict;
    /** The remediation directive Core sent with this block, if any. */
    patch;
    constructor(verdict, message, patch = null) {
        super(message);
        this.name = 'GovernanceBlockedError';
        this.verdict = verdict;
        this.patch = patch;
    }
}
exports.GovernanceBlockedError = GovernanceBlockedError;
/**
 * Read a patch off a verdict or approval-poll response, if it carries a usable
 * one. Core has already validated the shape; a body that is not an object
 * degrades to "no directive", as it does on Core.
 */
function patchFrom(response) {
    const patch = response?.patch;
    if (patch == null || typeof patch !== 'object' || Array.isArray(patch))
        return null;
    return patch;
}
/**
 * Append the policy's suggested input to a block message. The message is what
 * reaches the model when a governed call is blocked, so the model can retry
 * with it — and that retry is governed again. The node never applies the patch
 * itself.
 */
function withPatchHint(message, patch) {
    if (patch == null || !('new_input' in patch))
        return message;
    let suggestion;
    try {
        suggestion = JSON.stringify(patch.new_input);
    }
    catch {
        return message;
    }
    if (suggestion === undefined)
        return message;
    return `${message} — policy suggests retrying with: ${suggestion}`;
}
class GuardrailsValidationError extends Error {
    reasons;
    constructor(reasons) {
        super(reasons.length > 0 ? reasons.join('; ') : 'Guardrails validation failed');
        this.name = 'GuardrailsValidationError';
        this.reasons = reasons;
    }
}
exports.GuardrailsValidationError = GuardrailsValidationError;
/**
 * Recover one of our own governance errors from anywhere in an error's cause
 * chain. Needed because a GovernanceHaltError/GovernanceBlockedError thrown
 * *inside* a patched fetch (e.g. when a mid-call HTTP hook evaluation gets
 * rejected) surfaces to the caller through whatever HTTP client library made
 * that call — and most Node HTTP clients (the OpenAI SDK included) catch
 * ANY error their fetch implementation throws and wrap it in a generic
 * transport error (e.g. `APIConnectionError` with the fixed message
 * "Connection error."), stashing the real cause in `.cause`. Without
 * unwrapping, both the error surfaced to the user AND the closure telemetry
 * sent to Core would show "Connection error." instead of the real reason
 * (e.g. "Activity rejected: ..."). Mirrors extractGovernanceBlocked's cause-
 * chain walk but recognizes all three governance error types, not just
 * GovernanceBlockedError.
 */
function unwrapGovernanceError(err) {
    const seen = new Set();
    let current = err;
    while (current != null && !seen.has(current)) {
        seen.add(current);
        if (current instanceof GovernanceHaltError ||
            current instanceof GovernanceBlockedError ||
            current instanceof GuardrailsValidationError) {
            return current;
        }
        if (typeof current === 'object') {
            const record = current;
            current = record.cause ?? record.context;
        }
        else {
            current = null;
        }
    }
    return null;
}
/**
 * Format the "a human rejected this activity" message. Previously each poll
 * loop built this inline as `Activity rejected: ${response.reason ?? 'Activity
 * rejected'}`, which — whenever Core didn't send a reason — produced the
 * redundant "Activity rejected: Activity rejected".
 */
function formatActivityRejectedMessage(reason) {
    const trimmed = typeof reason === 'string' ? reason.trim() : '';
    return trimmed ? `Activity rejected: ${trimmed}` : 'Activity rejected (no reason provided)';
}
/**
 * The approval Core opened for a REQUIRE_APPROVAL verdict: `approval_id`,
 * else `governance_event_id` (else a bare `id`).
 */
function awaitedApprovalId(response) {
    const id = response.approval_id ?? response.approvalId ?? response.governance_event_id ?? response.id;
    return typeof id === 'string' && id ? id : undefined;
}
/**
 * Whether a polled final decision belongs to a different approval than the one
 * being waited on, and so must not be acted on.
 *
 * Core keys approval polls on (workflow_id, run_id, activity_id), which two
 * approvals of one activity share. Once the newer approval is decided, Core
 * can answer with the older one; acting on that turns a rejection into an
 * approval. Unknown ids on either side are not treated as a mismatch.
 */
function isDecisionForAnotherApproval(poll, awaitedId) {
    const polledId = poll.approval_id ?? poll.id;
    return typeof polledId === 'string' && polledId !== '' && awaitedId != null && polledId !== awaitedId;
}
/**
 * enforce_verdict(response, phase) — direct port.
 *
 * Throws GovernanceHaltError/GovernanceBlockedError on halt/block.
 * Returns VerdictResult({ requiresHitl: true }) on require_approval.
 * Returns VerdictResult({ requiresHitl: false }) on allow/monitor/constrain.
 */
function enforceVerdict(response, phase) {
    const arm = verdictFromString(response.arm ?? response.verdict);
    if (arm === 'halt') {
        throw new GovernanceHaltError(`OpenBox governance halt at ${phase}: ${response.reason ?? 'halted by policy'}`);
    }
    if (arm === 'block') {
        const patch = patchFrom(response);
        throw new GovernanceBlockedError('block', withPatchHint(`OpenBox governance block at ${phase}: ${response.reason ?? 'blocked by policy'}`, patch), patch);
    }
    const guardrails = response.guardrails_result ?? response.guardrailsResult;
    if (guardrails && guardrails.validation_passed === false) {
        const reasons = Array.isArray(guardrails.reasons)
            ? guardrails.reasons
                .map((r) => r.reason)
                .filter((r) => typeof r === 'string' && r.length > 0)
            : [];
        throw new GuardrailsValidationError(reasons);
    }
    if (arm === 'require_approval') {
        return { requiresHitl: true, approvalId: awaitedApprovalId(response) };
    }
    return { requiresHitl: false };
}
/**
 * Every decision name Core sends (v1.1 verdicts + v1.0 actions), normalized as
 * `verdictFromString` normalizes them. The base SDKs' known-decision set.
 */
const KNOWN_DECISIONS = new Set([
    'allow',
    'constrain',
    'require_approval',
    'request_approval',
    'block',
    'halt',
    'continue',
    'stop',
]);
/** True when `value` is a decision name Core sends — not a blank, a typo, or a name this node does not know. */
function isKnownDecision(value) {
    return typeof value === 'string' && KNOWN_DECISIONS.has(value.trim().toLowerCase().replace(/-/g, '_'));
}
/**
 * The decision an approval poll carries, or null while it is still pending.
 *
 * Strict, unlike `verdictFromString`: at the human-approval trust boundary a
 * missing, blank or unknown decision is still pending — never an approval
 * (the base SDKs' ApprovalResult rule). `action` wins over `verdict` when both
 * are present, as in the base SDKs; `arm` is read last.
 */
function approvalDecision(response) {
    for (const candidate of [response.action, response.verdict, response.arm]) {
        if (typeof candidate !== 'string' || candidate.trim() === '')
            continue;
        return isKnownDecision(candidate) ? verdictFromString(candidate.trim()) : null;
    }
    return null;
}
function verdictFromString(value) {
    if (typeof value !== 'string')
        return 'allow';
    const normalized = value.toLowerCase().replace(/-/g, '_');
    if (normalized === 'continue')
        return 'allow';
    if (normalized === 'stop')
        return 'halt';
    if (normalized === 'request_approval')
        return 'require_approval';
    if (normalized === 'allow' ||
        normalized === 'monitor' ||
        normalized === 'constrain' ||
        normalized === 'block' ||
        normalized === 'halt' ||
        normalized === 'require_approval') {
        return normalized;
    }
    return 'allow';
}
