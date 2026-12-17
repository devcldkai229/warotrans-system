import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { upscalePngNearestNeighbor } from '../crispMapRaster';

const MAX_CACHE_ENTRIES = 4;
const RASTER_TIMEOUT_MS = 15_000;
const crispRasterCache = new Map<string, string>();

export function clearCrispMapRasterCache(): void {
  crispRasterCache.clear();
}

function stableCacheUri(uri: string): string {
  try {
    const parsed = new URL(uri);
    parsed.searchParams.delete('access_token');
    return parsed.toString();
  } catch {
    return uri.replace(/([?&])access_token=[^&]*&?/i, '$1').replace(/[?&]$/, '');
  }
}

function cacheCrispUri(key: string, value: string): void {
  if (crispRasterCache.has(key)) {
    crispRasterCache.delete(key);
  }
  crispRasterCache.set(key, value);
  while (crispRasterCache.size > MAX_CACHE_ENTRIES) {
    const oldest = crispRasterCache.keys().next().value;
    if (oldest !== undefined) {
      crispRasterCache.delete(oldest);
    } else {
      break;
    }
  }
}

/**
 * Fetches binary bytes reliably across iOS/Android React Native using XMLHttpRequest
 * (`responseType = 'arraybuffer'`), avoiding `whatwg-fetch`'s missing `response.arrayBuffer()`.
 */
function fetchArrayBufferNative(
  uri: string,
  headers?: Record<string, string>,
): { promise: Promise<Uint8Array | null>; abort: () => void } {
  let xhr: XMLHttpRequest | null = null;
  const promise = new Promise<Uint8Array | null>((resolve) => {
    if (typeof XMLHttpRequest === 'undefined') {
      resolve(null);
      return;
    }
    xhr = new XMLHttpRequest();
    xhr.open('GET', uri, true);
    xhr.responseType = 'arraybuffer';
    xhr.timeout = RASTER_TIMEOUT_MS;
    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        xhr.setRequestHeader(key, value);
      }
    }
    xhr.onload = () => {
      if (xhr && xhr.status >= 200 && xhr.status < 300 && xhr.response instanceof ArrayBuffer) {
        resolve(new Uint8Array(xhr.response));
      } else {
        resolve(null);
      }
    };
    xhr.onerror = () => resolve(null);
    xhr.ontimeout = () => resolve(null);
    xhr.onabort = () => resolve(null);
    try {
      xhr.send();
    } catch {
      resolve(null);
    }
  });
  return {
    promise,
    abort: () => {
      try {
        xhr?.abort();
      } catch {
        // Ignore abort errors on already-completed requests.
      }
    },
  };
}

/**
 * On native iOS/Android, `<Image>` uses bilinear interpolation when scaling up
 * small ROS occupancy-grid PNGs (e.g. 75×89 px) and iOS does not support CSS
 * `filter: invert(...)` on views. This hook fetches the PNG via native XHR,
 * applies integer nearest-neighbor upscaling plus dark-mode pixel remapping
 * when `isDark` is true, and caches the resulting PNG data URI.
 */
export function useCrispMapRaster(
  uri: string | null,
  enabled: boolean,
  isDark = false,
  headers?: Record<string, string>,
): string | null {
  const shouldProcess = Platform.OS !== 'web' && enabled && Boolean(uri);
  const cacheKey = uri ? `${isDark ? 'dark' : 'light'}:${stableCacheUri(uri)}` : '';
  const authHeader = headers?.Authorization ?? '';
  const [state, setState] = useState<{ key: string; dataUri: string | null; failed?: boolean } | null>(() => {
    if (!shouldProcess || !cacheKey) return null;
    const cached = crispRasterCache.get(cacheKey);
    return cached ? { key: cacheKey, dataUri: cached } : null;
  });

  useEffect(() => {
    if (!shouldProcess || !uri || !cacheKey) return;

    const cached = crispRasterCache.get(cacheKey);
    if (cached) {
      setState({ key: cacheKey, dataUri: cached });
      return;
    }

    let cancelled = false;
    const req = fetchArrayBufferNative(uri, authHeader ? { Authorization: authHeader } : undefined);

    void req.promise.then((bytes) => {
      if (cancelled) return;
      if (!bytes) {
        setState({ key: cacheKey, dataUri: null, failed: true });
        return;
      }
      const result = upscalePngNearestNeighbor(bytes, { dark: isDark });
      if (!result) {
        setState({ key: cacheKey, dataUri: null, failed: true });
        return;
      }
      cacheCrispUri(cacheKey, result.dataUri);
      setState({ key: cacheKey, dataUri: result.dataUri });
    });

    return () => {
      cancelled = true;
      req.abort();
    };
  }, [uri, cacheKey, isDark, shouldProcess, authHeader]);

  if (!shouldProcess || !uri) return uri;
  if (state && state.key === cacheKey) {
    if (state.dataUri) return state.dataUri;
    if (state.failed) return uri;
  }
  const cached = crispRasterCache.get(cacheKey);
  if (cached) return cached;
  // Wait for XHR decoding instead of launching a redundant parallel <Image> network download.
  return null;
}
