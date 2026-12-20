/**
 * WaroTrans Mobile API Client.
 *
 * Connects directly to the WaroTrans .NET 10 Web Host (default: http://localhost:5090).
 * Handles authentication headers, JSON body serialization, ProblemDetails parsing,
 * automatic token refresh on HTTP 401, and standard network error handling.
 */

import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { localizeServerMessage, t } from '../i18n';
import {
  getStoredRefreshToken,
  saveStoredAccessToken,
  saveStoredRefreshToken,
  clearAllStoredAuth,
} from './secureStore';

const DEFAULT_API_URL = 'http://localhost:5090';

/**
 * Hosts that mean "this machine". On a handset `localhost` is the handset itself,
 * so these are the only values worth rewriting when the app runs on a real device.
 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1']);

function resolveConfiguredApiUrl(): string {
  if (typeof process !== 'undefined' && process.env?.EXPO_PUBLIC_API_URL) {
    return process.env.EXPO_PUBLIC_API_URL.replace(/\/+$/, '');
  }
  return DEFAULT_API_URL;
}

/**
 * The dev machine's LAN address, as reported by the Metro server the app is
 * already connected to. Null when Metro is unreachable or is itself on loopback.
 */
function resolveMetroHost(): string | null {
  try {
    const hostUri =
      Constants.expoConfig?.hostUri ?? Constants.expoGoConfig?.debuggerHost ?? null;
    if (!hostUri) return null;
    const host = hostUri
      .split('//')
      .pop()!
      .split('/')[0]
      .split(':')[0]
      .trim();
    return host && !LOOPBACK_HOSTS.has(host.toLowerCase()) ? host : null;
  } catch {
    return null;
  }
}

/** The host in the browser's address bar, or null when the page is opened on the dev machine itself. */
function resolvePageHost(): string | null {
  if (typeof window === 'undefined') return null;
  const host = window.location?.hostname;
  return host && !LOOPBACK_HOSTS.has(host.toLowerCase()) ? host : null;
}

/**
 * Base URL of the WaroTrans API.
 *
 * `localhost` means the device showing the app, not the dev machine, so a loopback
 * host is swapped for the host that served the app: Metro's on a real device, the
 * page's own on web. The scheme, port and path are kept. An explicitly
 * non-loopback URL is a real deployment target and is never rewritten.
 */
export function getApiBaseUrl(): string {
  const configured = resolveConfiguredApiUrl().replace(/\/+$/, '');
  const match = /^(https?):\/\/([^/:]+)(?::(\d+))?(.*)$/.exec(configured);
  if (!match || !LOOPBACK_HOSTS.has(match[2].toLowerCase())) return configured;

  const servingHost = Platform.OS === 'web' ? resolvePageHost() : resolveMetroHost();
  if (!servingHost) return configured;

  const [, scheme, , port, path] = match;
  return `${scheme}://${servingHost}${port ? `:${port}` : ''}${path ?? ''}`;
}

export interface ProblemError {
  property: string;
  code: string;
  message: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly errors: ProblemError[];

  constructor(
    status: number,
    code: string | null,
    message: string,
    errors: ProblemError[] = [],
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.errors = errors;
  }
}

export function getUserErrorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : t(fallback);
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';
}

/** A request that gets no answer fails instead of hanging (an unreachable Host must not leave a blank screen). */
export const REQUEST_TIMEOUT_MS = 15_000;

/** fetch with the caller's signal and a timeout; a timeout throws a network error, a caller's abort stays an abort. */
async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  if (typeof AbortController === 'undefined') return fetch(url, init);
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
  const caller = init.signal;
  const forward = () => timeout.abort();
  if (caller) {
    if (caller.aborted) timeout.abort();
    else caller.addEventListener('abort', forward, { once: true });
  }
  try {
    return await fetch(url, { ...init, signal: timeout.signal });
  } catch (error) {
    if (caller?.aborted) throw error;
    if (timeout.signal.aborted) throw new TypeError('Request timed out');
    throw error;
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener('abort', forward);
  }
}

function networkError(init: RequestInit = {}, path = ''): ApiError {
  const isWrite = !path.startsWith('/api/identity/') && init.method && !['GET', 'HEAD'].includes(init.method.toUpperCase());
  return new ApiError(0, 'NETWORK_ERROR', isWrite
    ? t('Could not confirm the result. Reconnect and check the latest status before trying again.')
    : t('Cannot reach the server. Check your connection and try again.'));
}

function httpErrorMessage(status: number): string {
  if (status >= 500) return t('The server is temporarily unavailable. Please try again shortly.');
  switch (status) {
    case 400: return t('Check the information entered and try again.');
    case 401: return t('Your session could not be verified. Please sign in again.');
    case 403: return t('You do not have permission to perform this action.');
    case 404: return t('This record is no longer available. Refresh to see the latest information.');
    case 409: return t('This action conflicts with the current status. Refresh before trying again.');
    case 429: return t('Too many requests. Wait a moment and try again.');
    default: return t('The request could not be completed. Please try again.');
  }
}

async function readResponse<T>(response: Response): Promise<T> {
  if (response.status === 204) return null as T;
  try {
    return await response.json() as T;
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new ApiError(502, 'INVALID_RESPONSE', t('The server response could not be read. Refresh to check the latest status.'));
  }
}

export interface ApiFetchInit extends RequestInit {
  /** Set to false on latency-sensitive commands (e.g. teleop velocity) that must never refresh & replay after 401. */
  allowRefresh?: boolean;
}

let inMemoryToken: string | null = null;
type TokenChangeListener = (token: string | null) => void;
const tokenListeners = new Set<TokenChangeListener>();
const sessionListeners = new Set<TokenChangeListener>();
let tokenVersion = 0;
let sessionEpoch = 0;
const expiredListeners = new Set<() => void>();

export function onSessionExpired(listener: () => void): () => void {
  expiredListeners.add(listener);
  return () => expiredListeners.delete(listener);
}

/**
 * Fires only on actual session boundaries (sign-in, sign-out, account switch, or session expiration),
 * NOT when the access JWT is silently rotated via refresh within the same session.
 */
export function onSessionChange(listener: TokenChangeListener): () => void {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
}

/** Advances the session boundary explicitly (e.g. switching accounts before a new token is set). */
export function advanceSessionEpoch(): void {
  sessionEpoch += 1;
}

function notifySessionListeners(token: string | null) {
  sessionListeners.forEach((fn) => {
    try {
      fn(token);
    } catch (err) {
      console.warn('Error in session change listener:', err);
    }
  });
}

function expireSession(expectedEpoch: number) {
  if (sessionEpoch !== expectedEpoch) return;
  setAccessTokenInternal(null, false);
  void clearAllStoredAuth();
  expiredListeners.forEach(listener => listener());
}

export function onAccessTokenChange(listener: TokenChangeListener): () => void {
  tokenListeners.add(listener);
  return () => tokenListeners.delete(listener);
}

function setAccessTokenInternal(token: string | null, sameSessionRefresh: boolean) {
  const previous = inMemoryToken;
  const changed = previous !== token;
  inMemoryToken = token;
  if (!changed) return;

  tokenVersion += 1;
  const crossedSessionBoundary = !sameSessionRefresh && (previous === null || token === null);
  if (crossedSessionBoundary) {
    sessionEpoch += 1;
  }

  tokenListeners.forEach((fn) => {
    try {
      fn(token);
    } catch (err) {
      console.warn('Error in token change listener:', err);
    }
  });

  if (crossedSessionBoundary) {
    notifySessionListeners(token);
  }
}

export function setAccessToken(token: string | null) {
  setAccessTokenInternal(token, false);
}

export function getAccessToken(): string | null {
  return inMemoryToken;
}

export const getBearerToken = getAccessToken;

async function parseApiError(response: Response): Promise<ApiError> {
  // Unexpected server failures may include stack traces or implementation details.
  if (response.status >= 500) return new ApiError(response.status, 'SERVER_ERROR', httpErrorMessage(response.status));
  let code: string | null = null;
  let message = httpErrorMessage(response.status);
  let errors: ProblemError[] = [];

  try {
    const data = await response.json();
    if (data && typeof data === 'object') {
      code = typeof data.code === 'string' ? data.code : null;
      const genericTitles = ['bad request', 'unauthorized', 'forbidden', 'not found', 'conflict', 'too many requests'];
      const title = typeof data.title === 'string' && !genericTitles.includes(data.title.toLowerCase()) ? data.title : undefined;
      const detail = [data.detail, data.message, title].find(value => typeof value === 'string' && value.trim());
      if (detail) message = detail;
      if (Array.isArray(data.errors)) {
        errors = data.errors.flatMap((error: unknown): ProblemError[] => {
          if (typeof error !== 'object' || error === null || !('message' in error) || typeof error.message !== 'string') return [];
          const errCode = 'code' in error && typeof error.code === 'string' ? error.code : 'validation';
          return [{ property: 'property' in error && typeof error.property === 'string' ? error.property : '',
            code: errCode, message: localizeServerMessage(errCode, error.message) }];
        });
      } else if (data.errors && typeof data.errors === 'object') {
        errors = Object.entries(data.errors).flatMap(([property, messages]) =>
          (Array.isArray(messages) ? messages : [messages]).map(msg => ({ property, code: 'validation', message: localizeServerMessage(null, String(msg)) })));
      }
      if (errors.length) {
        message = errors.map(error => error.message).join('\n');
      } else {
        message = localizeServerMessage(code, message);
      }
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
    // Empty or non-JSON body (e.g. 401 Unauthorized gateway error)
  }

  return new ApiError(response.status, code, message, errors);
}

let refreshPromise: Promise<string | null> | null = null;

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Pure-JS ASCII base64 decoder fallback when `globalThis.atob` is unavailable on Hermes. */
function decodeBase64Payload(padded: string): string {
  if (typeof globalThis.atob === 'function') {
    return globalThis.atob(padded);
  }
  const clean = padded.replace(/[\r\n\s]/g, '');
  let out = '';
  for (let i = 0; i < clean.length; i += 4) {
    const a = BASE64_ALPHABET.indexOf(clean[i]);
    const b = BASE64_ALPHABET.indexOf(clean[i + 1]);
    const c = clean[i + 2] === '=' ? -1 : BASE64_ALPHABET.indexOf(clean[i + 2]);
    const d = clean[i + 3] === '=' ? -1 : BASE64_ALPHABET.indexOf(clean[i + 3]);
    if (a < 0 || b < 0 || (clean[i + 2] !== '=' && c < 0) || (clean[i + 3] !== '=' && d < 0)) {
      throw new Error('Invalid base64');
    }
    const triple = (a << 18) | (b << 12) | ((c < 0 ? 0 : c) << 6) | (d < 0 ? 0 : d);
    out += String.fromCharCode((triple >> 16) & 0xff);
    if (c >= 0) out += String.fromCharCode((triple >> 8) & 0xff);
    if (d >= 0) out += String.fromCharCode(triple & 0xff);
  }
  return out;
}

/** Seconds until `token` expires (its `exp` claim), or null when it cannot be read. */
export function tokenSecondsLeft(token: string | null, nowMs: number = Date.now()): number | null {
  if (!token) return null;
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = part + '='.repeat((4 - (part.length % 4)) % 4);
    const json = JSON.parse(decodeBase64Payload(padded)) as { exp?: number };
    return typeof json.exp === 'number' ? json.exp - nowMs / 1000 : null;
  } catch {
    return null;
  }
}

/**
 * The access token, refreshed first when it expires within `minSeconds`. For callers that cannot retry on 401
 * themselves: the SignalR connection (the server closes it when the token expires) and map image URLs.
 */
export async function getFreshAccessToken(minSeconds = 30): Promise<string | null> {
  const token = inMemoryToken;
  if (!token) return null;
  const left = tokenSecondsLeft(token);
  if (left !== null && left > minSeconds) return token;
  if (!refreshPromise) {
    refreshPromise = performTokenRefresh().finally(() => {
      refreshPromise = null;
    });
  }
  try {
    return await refreshPromise;
  } catch {
    return inMemoryToken;
  }
}

async function performTokenRefresh(): Promise<string | null> {
  const epoch = sessionEpoch;
  const version = tokenVersion;
  try {
    const refreshToken = await getStoredRefreshToken();
    if (sessionEpoch !== epoch || tokenVersion !== version) return null;
    if (!refreshToken) {
      expireSession(epoch);
      return null;
    }

    const baseUrl = getApiBaseUrl();
    const refreshUrl = `${baseUrl}/api/identity/refresh`;

    const res = await fetchWithTimeout(refreshUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        refreshToken,
        useCookie: false,
      }),
    });

    if (sessionEpoch !== epoch || tokenVersion !== version) return null;
    if (!res.ok) {
      if ([400, 401, 403].includes(res.status)) {
        expireSession(epoch);
        return null;
      }
      // A refresh outage is not evidence that the saved session was revoked.
      throw await parseApiError(res);
    }

    const data = await readResponse<{ accessToken?: string; refreshToken?: string | null }>(res);
    // A logout or another login must not be undone by an old refresh response.
    if (sessionEpoch !== epoch || tokenVersion !== version) return null;
    if (data && typeof data.accessToken === 'string' && data.accessToken) {
      // The old refresh token is already spent: keep the new one first, or an app closed here has to sign in again.
      if (typeof data.refreshToken === 'string' && data.refreshToken) {
        await saveStoredRefreshToken(data.refreshToken);
      }
      if (sessionEpoch !== epoch || tokenVersion !== version) return null;
      await saveStoredAccessToken(data.accessToken);
      if (sessionEpoch !== epoch || tokenVersion !== version) return null;
      setAccessTokenInternal(data.accessToken, true);
      return data.accessToken;
    }
    throw new ApiError(502, 'INVALID_RESPONSE', t('The server response could not be read. Please try again.'));
  } catch (err) {
    if (sessionEpoch !== epoch || tokenVersion !== version) return null;
    if (isAbortError(err) || err instanceof ApiError) throw err;
    throw networkError();
  }
}

export async function apiFetch<T>(
  path: string,
  init: ApiFetchInit = {},
  overrideToken?: string | null,
): Promise<T> {
  const baseUrl = getApiBaseUrl();
  const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  const { allowRefresh = true, ...fetchInit } = init;

  const headers = new Headers(fetchInit.headers);
  headers.set('Accept', 'application/json');

  if (!headers.has('Content-Type') && fetchInit.body && typeof fetchInit.body === 'string') {
    headers.set('Content-Type', 'application/json');
  }

  const initialInMemoryToken = inMemoryToken;
  const token = overrideToken !== undefined ? overrideToken : initialInMemoryToken;
  const requestEpoch = sessionEpoch;
  const requestVersion = tokenVersion;
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  let response: Response;
  try {
    response = await fetchWithTimeout(url, {
      ...fetchInit,
      headers,
    });
  } catch (err) {
    if (fetchInit.signal?.aborted || isAbortError(err)) throw err;
    throw networkError(fetchInit, path);
  }

  if (!response.ok) {
    const isAuthEndpoint =
      path.includes('/api/identity/login') ||
      path.includes('/api/identity/refresh') ||
      path.includes('/api/identity/logout');

    // Allow auto-refresh for requests bound to the active session (including write calls passing
    // callerToken() === inMemoryToken), while blocking refresh on explicit foreign tokens,
    // allowRefresh: false (teleop), or after a session boundary change (logout / account switch).
    const boundToActiveSession =
      overrideToken === undefined ||
      (overrideToken !== null && overrideToken === initialInMemoryToken);

    if (response.status === 401 && !isAuthEndpoint && allowRefresh && boundToActiveSession) {
      if (sessionEpoch !== requestEpoch || !inMemoryToken) throw await parseApiError(response);
      if (!refreshPromise && tokenVersion === requestVersion) {
        refreshPromise = performTokenRefresh().finally(() => {
          refreshPromise = null;
        });
      }

      const freshToken =
        sessionEpoch !== requestEpoch
          ? null
          : tokenVersion !== requestVersion
            ? inMemoryToken
            : await refreshPromise;
      if (freshToken && sessionEpoch === requestEpoch) {
        const retryEpoch = sessionEpoch;
        // Retry the request once with fresh access token
        const retryHeaders = new Headers(fetchInit.headers);
        retryHeaders.set('Accept', 'application/json');
        if (!retryHeaders.has('Content-Type') && fetchInit.body && typeof fetchInit.body === 'string') {
          retryHeaders.set('Content-Type', 'application/json');
        }
        retryHeaders.set('Authorization', `Bearer ${freshToken}`);

        let retryResponse: Response;
        try {
          retryResponse = await fetchWithTimeout(url, {
            ...fetchInit,
            headers: retryHeaders,
          });
        } catch (err) {
          if (fetchInit.signal?.aborted || isAbortError(err)) throw err;
          throw networkError(fetchInit, path);
        }

        if (retryResponse.ok) {
          return readResponse<T>(retryResponse);
        }

        if (retryResponse.status === 401) expireSession(retryEpoch);
        throw await parseApiError(retryResponse);
      }
    }

    throw await parseApiError(response);
  }

  return readResponse<T>(response);
}
