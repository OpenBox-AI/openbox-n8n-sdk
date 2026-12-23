"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.GovernanceContractError = exports.GovernanceRefusalError = exports.GovernanceAuthError = exports.GovernanceHardError = exports.SoftGovernanceError = exports.EVALUATE_MAX_ATTEMPTS = exports.REQUEST_ID_HEADER = exports.IDEMPOTENCY_KEY_HEADER = void 0;
exports.workloadHttpFor = workloadHttpFor;
exports.toGovernanceError = toGovernanceError;
exports.getOpenBoxCredentials = getOpenBoxCredentials;
exports.openboxRequest = openboxRequest;
exports.isWorkloadIdentityFailure = isWorkloadIdentityFailure;
exports.findGovernanceHardError = findGovernanceHardError;
/* eslint-disable @n8n/community-nodes/require-node-api-error */
const n8n_workflow_1 = require("n8n-workflow");
const OpenBoxApi_credentials_1 = require("../credentials/OpenBoxApi.credentials");
const crypto_1 = require("crypto");
const ignored_urls_1 = require("./ignored-urls");
const verdict_1 = require("./langchain/verdict");
const signing_1 = require("./signing");
const workload_identity_1 = require("./workload-identity");
const OPENBOX_TIMEOUT_MS = 35_000;
// setTimeout via require, as elsewhere in this package (n8n's community-node
// lint restricts the bare global).
const _timersMod = 'timers';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { setTimeout: _setTimeout } = require(_timersMod);
/** Core's v1 paths and their v3 (workload identity) counterparts. */
const V3_PATHS = {
    '/api/v1/governance/evaluate': '/api/v3/governance/evaluate',
    '/api/v1/governance/approval': '/api/v3/governance/approval',
    '/api/v1/auth/validate': '/api/v3/auth/validate',
};
/** n8n's request helper as the raw transport for the workload bootstrap and token exchange. */
function workloadHttpFor(
// eslint-disable-next-line @typescript-eslint/no-explicit-any
helpers, timeoutMs) {
    return async ({ method, url, headers, body }) => {
        const response = await helpers.httpRequest({
            method,
            url,
            headers,
            body,
            json: false,
            timeout: timeoutMs,
            returnFullResponse: true,
            ignoreHttpStatusErrors: true,
        });
        const raw = response?.body;
        const text = typeof raw === 'string' ? raw
            : Buffer.isBuffer(raw) ? raw.toString('utf-8')
                : raw == null ? ''
                    : JSON.stringify(raw);
        return { status: Number(response?.statusCode ?? 0), body: text };
    };
}
/**
 * Map a workload-identity failure onto the client's error contract. Every
 * kind fails closed, whatever onApiError says: without a workload token the
 * request cannot be governed, and a Keycloak or bootstrap outage must never
 * silently degrade to "run ungoverned" (as in both base SDKs).
 */
function toGovernanceError(err) {
    return new GovernanceAuthError(err.message, err.statusCode ?? 0, err);
}
async function getOpenBoxCredentials(ctx) {
    try {
        const raw = await ctx.getCredentials('openBoxApi');
        if (raw && raw.apiKey) {
            return (0, OpenBoxApi_credentials_1.normalizeOpenBoxCredentials)(raw);
        }
    }
    catch {
        // fall through
    }
    throw new n8n_workflow_1.NodeApiError(ctx.getNode(), {
        message: 'OpenBox API key not set',
        description: 'Attach an OpenBox credential to this node.',
    });
}
async function openboxRequest(ctx, options) {
    const credentials = await getOpenBoxCredentials(ctx);
    const timeoutMs = options.timeoutMs ?? OPENBOX_TIMEOUT_MS;
    // Serialize body before signing so the bytes we hash == the bytes we send.
    const bodyBytes = (0, signing_1.serializeBody)(options.body ?? null);
    // v3 workload identity when the credential carries a workload key and Core
    // has an authority for the agent; otherwise the legacy v1 path (DID-signed
    // when a DID is configured).
    let workloadToken = null;
    let path = options.path;
    if (credentials.workloadPrivateKey && V3_PATHS[options.path]) {
        try {
            const auth = await (0, workload_identity_1.getWorkloadAuth)(workloadHttpFor(ctx.helpers, timeoutMs), {
                apiUrl: credentials.openboxUrl,
                apiKey: credentials.apiKey,
                privateKeyPem: credentials.workloadPrivateKey,
                coreHeaders: (0, signing_1.buildSignedHeaders)('GET', '/api/v3/auth/bootstrap', Buffer.alloc(0), credentials.apiKey),
            });
            if (auth) {
                workloadToken = auth.token;
                path = V3_PATHS[options.path];
            }
        }
        catch (err) {
            if (err instanceof workload_identity_1.WorkloadIdentityError) {
                ctx.logger?.error(`OpenBox workload identity failed (${err.kind}); the governance request was refused: ${err.message}`, { kind: err.kind, statusCode: err.statusCode, path: options.path });
                throw toGovernanceError(err);
            }
            throw err;
        }
    }
    const url = `${credentials.openboxUrl}${path}`;
    const isEvaluate = options.path === EVALUATE_PATH_V1;
    // Re-built per attempt: a DID signature carries a fresh nonce (Core rejects
    // a replayed one) over the same body bytes.
    const headersFor = (requestId) => {
        const headers = workloadToken != null
            ? {
                ...(0, signing_1.buildSignedHeaders)(options.method, path, bodyBytes, credentials.apiKey),
                [workload_identity_1.WORKLOAD_TOKEN_HEADER]: workloadToken,
            }
            : (0, signing_1.buildSignedHeaders)(options.method, path, bodyBytes, credentials.apiKey, credentials.agentDid, credentials.agentPrivateKey);
        if (options.traceId)
            headers['X-OpenBox-Trace-Id'] = options.traceId;
        if (requestId != null) {
            headers[exports.IDEMPOTENCY_KEY_HEADER] = requestId;
            headers[exports.REQUEST_ID_HEADER] = requestId;
        }
        return headers;
    };
    const send = (attemptTimeoutMs, requestId) => exchange(ctx, {
        method: options.method,
        url,
        headers: headersFor(requestId),
        json: false,
        timeout: attemptTimeoutMs,
        body: bodyBytes.length > 0 ? bodyBytes : undefined,
        qs: options.qs,
        returnFullResponse: true,
        ignoreHttpStatusErrors: true,
    });
    const answer = isEvaluate
        ? await sendWithRetries(ctx, send, timeoutMs)
        : await send(timeoutMs, null);
    return interpretAnswer(ctx, answer, {
        isEvaluate,
        onAuthRejected: () => {
            // On v3 the token this request carried is discarded (Core does not tell
            // an expired token from a changed authority) and the request is not
            // replayed; the next one bootstraps again.
            if (workloadToken != null && credentials.workloadPrivateKey) {
                (0, workload_identity_1.invalidateWorkloadToken)({ apiUrl: credentials.openboxUrl, apiKey: credentials.apiKey, privateKeyPem: credentials.workloadPrivateKey }, workloadToken);
            }
        },
    });
}
// ── Core's answer ─────────────────────────────────────────────────────────────
const EVALUATE_PATH_V1 = '/api/v1/governance/evaluate';
/** Core's evaluate idempotency header: a repeated key replays the completed first attempt's verdict. */
exports.IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
/** Core meters one evaluation per value; the same on every retry of one evaluation. */
exports.REQUEST_ID_HEADER = 'X-Request-ID';
/** Outage retries for evaluate: at most this many attempts, inside the request timeout, with 200/400 ms backoff. */
exports.EVALUATE_MAX_ATTEMPTS = 3;
const EVALUATE_RETRY_BASE_MS = 200;
const REFUSAL_STATUSES = new Set([401, 402, 403]);
const CORE_TEXT_MAX_CHARS = 500;
/**
 * Send one request. Every answer comes back as a status and body text so the
 * caller can apply Core's error contract (the status alone is not enough: a
 * refusal can arrive on any status). Also accepts a helper that throws on an
 * HTTP error, as some n8n versions do.
 */
async function exchange(ctx, requestOptions) {
    let raw;
    try {
        // The SDK's own traffic: never captured as a hook span, whatever the URL.
        raw = await (0, ignored_urls_1.runInternal)(() => ctx.helpers.httpRequest(requestOptions));
    }
    catch (err) {
        const status = extractHttpStatusCode(err);
        if (status == null) {
            return { kind: 'unreachable', message: err instanceof Error ? err.message : String(err), cause: err };
        }
        return { kind: 'response', status, text: errorBodyText(err), cause: err };
    }
    if (raw != null && typeof raw === 'object' && !Buffer.isBuffer(raw) && 'statusCode' in raw) {
        const full = raw;
        return { kind: 'response', status: Number(full.statusCode ?? 0), text: bodyText(full.body) };
    }
    // A helper that returned the body alone answered 2xx.
    return { kind: 'response', status: 200, text: bodyText(raw) };
}
function bodyText(body) {
    if (body == null)
        return null;
    if (typeof body === 'string')
        return body;
    if (Buffer.isBuffer(body))
        return body.toString('utf-8');
    try {
        return JSON.stringify(body);
    }
    catch {
        return null;
    }
}
/** The body Core sent with an HTTP error, as a throwing helper carries it. */
function errorBodyText(err) {
    if (err == null || typeof err !== 'object')
        return null;
    const e = err;
    const response = e.response;
    return bodyText(response?.body ?? response?.data ?? e.body ?? null);
}
function parseJson(text) {
    if (text == null || text.trim() === '')
        return undefined;
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
function stringField(body, key) {
    if (body == null || typeof body !== 'object')
        return null;
    const value = body[key];
    return typeof value === 'string' && value ? value : null;
}
/** C0, DEL, C1 and the Unicode line/paragraph separators, which can break a log line. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARACTERS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+', 'g');
/** Text from Core or a proxy, for logs and errors: control characters flattened, length capped. */
function coreText(value, maxChars = CORE_TEXT_MAX_CHARS) {
    const flat = value.replace(CONTROL_CHARACTERS, ' ');
    return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}
/** Core's `upgrade_url`, only when it is a plain http(s) URL. */
function httpUrl(value) {
    if (value == null || /[^\x21-\x7e]/.test(value))
        return null;
    try {
        const { protocol } = new URL(value);
        return protocol === 'https:' || protocol === 'http:' ? value : null;
    }
    catch {
        return null;
    }
}
/** A JSON object whose decision (a non-blank `verdict`, else `action`) is a name Core sends. */
function isVerdictBody(body) {
    if (body == null || typeof body !== 'object' || Array.isArray(body))
        return false;
    const record = body;
    const verdict = record.verdict;
    const decision = typeof verdict === 'string' && verdict.trim() ? verdict : record.action;
    return (0, verdict_1.isKnownDecision)(decision);
}
/**
 * Evaluate with bounded outage retries: a timeout, a network error or a 5xx
 * (without `refusal: true`) is retried, at most EVALUATE_MAX_ATTEMPTS times,
 * inside the request timeout counted from the first attempt. The first
 * attempt gets the whole timeout; a retry is sent only when more than twice
 * its backoff is left. Every attempt of one evaluation carries the same
 * Idempotency-Key and X-Request-ID, so Core replays a completed attempt's
 * verdict and meters the evaluation once.
 */
async function sendWithRetries(ctx, send, timeoutMs) {
    const requestId = (0, crypto_1.randomUUID)();
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 1;; attempt += 1) {
        const attemptTimeoutMs = attempt === 1 ? timeoutMs : Math.max(1, deadline - Date.now());
        const answer = await send(attemptTimeoutMs, requestId);
        if (!isOutage(answer))
            return answer;
        const backoffMs = EVALUATE_RETRY_BASE_MS * 2 ** (attempt - 1);
        if (attempt >= exports.EVALUATE_MAX_ATTEMPTS || deadline - Date.now() <= 2 * backoffMs)
            return answer;
        ctx.logger?.warn(`OpenBox evaluate ${describeOutage(answer)}; retry ${attempt + 1}/${exports.EVALUATE_MAX_ATTEMPTS} in ${backoffMs}ms`);
        await new Promise((resolve) => _setTimeout(resolve, backoffMs));
    }
}
/** A timeout, network error or 5xx — not a refusal, which is never retried. */
function isOutage(answer) {
    if (answer.kind === 'unreachable')
        return true;
    if (answer.status < 500)
        return false;
    const body = parseJson(answer.text);
    return !(body != null && typeof body === 'object' && body.refusal === true);
}
function describeOutage(answer) {
    if (answer.kind === 'unreachable')
        return `unreachable (${coreText(answer.message, 200)})`;
    const message = stringField(parseJson(answer.text), 'message');
    return message ? `failed: HTTP ${answer.status} ${coreText(message, 200)}` : `failed: HTTP ${answer.status}`;
}
/**
 * Core's error contract, applied to one answer:
 * - refusal (401/402/403, or `refusal: true` on any status) → always throws,
 *   whatever onApiError says: 401/403 a GovernanceAuthError, anything else a
 *   GovernanceRefusalError;
 * - outage (unreachable or 5xx), or another 4xx → SoftGovernanceError
 *   (onApiError decides);
 * - a 2xx evaluate answer that is not a known verdict (`{}`, not JSON, an
 *   unknown name) → GovernanceContractError under every policy: read
 *   leniently it would be a silent ALLOW.
 */
function interpretAnswer(ctx, answer, opts) {
    if (answer.kind === 'unreachable') {
        throw new SoftGovernanceError(`Governance API unreachable: ${answer.message}`, answer.cause);
    }
    const { status, text } = answer;
    const body = parseJson(text);
    const flagged = body != null && typeof body === 'object' && body.refusal === true;
    if (flagged || REFUSAL_STATUSES.has(status)) {
        const message = stringField(body, 'message');
        if (status === 401 || status === 403) {
            // Auth/signing failures always hard-fail, regardless of onApiError —
            // a revoked/invalid key must never silently degrade to "run ungoverned".
            opts.onAuthRejected();
            throw new GovernanceAuthError(message ? `HTTP ${status}: ${coreText(message)}` : `Governance API auth rejected (HTTP ${status})`, status, answer.cause ?? null);
        }
        const refusal = new GovernanceRefusalError({
            httpStatus: status,
            coreMessage: message ? coreText(message) : `HTTP ${status}`,
            refusalReason: stringField(body, 'refusal_reason') != null ? coreText(stringField(body, 'refusal_reason'), 100) : null,
            upgradeUrl: httpUrl(stringField(body, 'upgrade_url')),
        });
        ctx.logger?.error(`${refusal.message} Blocking regardless of On API Error; not retried.`);
        throw refusal;
    }
    if (status < 200 || status >= 300) {
        const message = stringField(body, 'message');
        throw new SoftGovernanceError(`Governance API error: HTTP ${status}${message ? ` ${coreText(message)}` : ''}`, answer.cause ?? null);
    }
    if (opts.isEvaluate && !isVerdictBody(body)) {
        const shape = body === undefined ? `not JSON: ${coreText(text ?? '', 200)}` : coreText(JSON.stringify(body), 200);
        const error = new GovernanceContractError(`OpenBox Core answered evaluate with HTTP ${status} but no known verdict (${shape}). This is a contract ` +
            'violation, not an outage, so it blocks whatever On API Error says; check that the API Base URL points at ' +
            'OpenBox Core and that the node and Core versions are compatible.');
        ctx.logger?.error(error.message);
        throw error;
    }
    if (body === undefined) {
        throw new SoftGovernanceError(`Governance API returned an unparseable body (HTTP ${status})`, null);
    }
    return body;
}
/**
 * Best-effort extraction of an HTTP status code from whatever shape n8n's
 * httpRequest helper (or an upstream NodeApiError) throws. Different n8n
 * versions/transports surface this differently, so several paths are tried.
 */
function extractHttpStatusCode(err) {
    if (err == null || typeof err !== 'object')
        return null;
    const e = err;
    const candidates = [
        e.statusCode,
        e.httpCode,
        e.response?.statusCode,
        e.response?.status,
        e.cause?.statusCode,
        e.cause?.response?.status,
    ];
    for (const c of candidates) {
        const n = typeof c === 'string' ? Number(c) : c;
        if (typeof n === 'number' && Number.isFinite(n))
            return n;
    }
    return null;
}
/**
 * Marker error for governance/network failures. Callers that can safely
 * continue (fail-open) catch this; callers that must fail hard re-throw it
 * as a NodeApiError.
 */
class SoftGovernanceError extends Error {
    cause;
    constructor(message, cause) {
        super(message);
        this.name = 'SoftGovernanceError';
        this.cause = cause;
    }
}
exports.SoftGovernanceError = SoftGovernanceError;
/**
 * A failure that always blocks — never caught as fail-open, whatever the
 * configured onApiError says: Core refused the request, rejected the
 * credential, or answered with no usable verdict, or no workload identity
 * could be obtained. Every fail-closed check tests for this base class.
 */
class GovernanceHardError extends Error {
    cause;
    constructor(message, cause = null) {
        super(message);
        this.name = 'GovernanceHardError';
        this.cause = cause;
    }
}
exports.GovernanceHardError = GovernanceHardError;
/**
 * A 401/403 from Core, or any workload identity failure (`cause` is then the
 * WorkloadIdentityError).
 */
class GovernanceAuthError extends GovernanceHardError {
    statusCode;
    constructor(message, statusCode, cause) {
        super(message, cause);
        this.name = 'GovernanceAuthError';
        this.statusCode = statusCode;
    }
}
exports.GovernanceAuthError = GovernanceAuthError;
/**
 * Core refused the request: HTTP 402, or `refusal: true` on a status other
 * than 401/403 (a plan limit, a licence). The same request is refused again
 * until something outside the node changes, so it is never retried.
 */
class GovernanceRefusalError extends GovernanceHardError {
    httpStatus;
    refusalReason;
    upgradeUrl;
    coreMessage;
    constructor(details) {
        const detail = details.refusalReason ? `HTTP ${details.httpStatus}, ${details.refusalReason}` : `HTTP ${details.httpStatus}`;
        super(`OpenBox Core refused the request (${detail}): ${details.coreMessage}` +
            (details.upgradeUrl ? ` Upgrade: ${details.upgradeUrl}` : ''));
        this.name = 'GovernanceRefusalError';
        this.httpStatus = details.httpStatus;
        this.refusalReason = details.refusalReason;
        this.upgradeUrl = details.upgradeUrl;
        this.coreMessage = details.coreMessage;
    }
}
exports.GovernanceRefusalError = GovernanceRefusalError;
/** A 2xx evaluate answer that is not a known verdict: a contract violation, not an outage. */
class GovernanceContractError extends GovernanceHardError {
    constructor(message) {
        super(message);
        this.name = 'GovernanceContractError';
    }
}
exports.GovernanceContractError = GovernanceContractError;
/** True when the auth failure came from the workload identity, not from Core rejecting a request. */
function isWorkloadIdentityFailure(err) {
    return err.cause instanceof workload_identity_1.WorkloadIdentityError;
}
/**
 * The always-blocking governance error behind `err`, also when an LLM or tool
 * client wrapped it (e.g. openai's "Connection error." keeps it as `cause`).
 */
function findGovernanceHardError(err) {
    const seen = new Set();
    let current = err;
    while (current != null && typeof current === 'object' && !seen.has(current)) {
        if (current instanceof GovernanceHardError)
            return current;
        seen.add(current);
        current = current.cause;
    }
    return null;
}
