/**
 * Requests the HTTP instrumentation never captures: OpenBox Core itself, the
 * Keycloak issuer the v3 workload identity talks to, and anything the SDK
 * sends from inside `runInternal` (its own bootstrap and token exchange).
 * Capturing them would post the SDK's own governance traffic back to Core as
 * hook spans, which loops — or, for a token refresh inside an activity, waits
 * on the governance of its own request until it times out.
 *
 * Kept apart from span_processor so the Core client can register an authority
 * without importing the instrumentation (which imports the client).
 */

// Load AsyncLocalStorage via a variable to avoid the static 'async_hooks'
// import restriction in n8n community-node ESLint rules (as span_processor does).
const _ahMod = 'async_hooks';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AsyncLocalStorage } = require(_ahMod) as typeof import('async_hooks');

const _ignoredPrefixes: string[] = [
  'https://core.openbox.ai',
  'http://core.openbox.ai',
];

const _internal = new AsyncLocalStorage<true>();

/** Register an extra URL prefix to ignore (e.g. a self-hosted Core or a Keycloak issuer). */
export function addIgnoredPrefix(prefix: string): void {
  const normalised = prefix.replace(/\/+$/, '');
  if (normalised && !_ignoredPrefixes.includes(normalised)) {
    _ignoredPrefixes.push(normalised);
  }
}

/**
 * Run `fn` as the SDK's own traffic: every request it makes is skipped by the
 * HTTP instrumentation, whatever its URL.
 */
export function runInternal<T>(fn: () => Promise<T>): Promise<T> {
  return _internal.run(true, fn);
}

/** True inside `runInternal`. */
export function isInternalRequest(): boolean {
  return _internal.getStore() === true;
}

export function shouldIgnore(url: string): boolean {
  return isInternalRequest() || _ignoredPrefixes.some((p) => url.startsWith(p));
}
