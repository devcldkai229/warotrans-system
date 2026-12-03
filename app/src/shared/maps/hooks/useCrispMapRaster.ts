import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { upscalePngNearestNeighbor } from '../crispMapRaster';

const MAX_CACHE_ENTRIES = 6;
const crispRasterCache = new Map<string, string>();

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
 * On native iOS/Android, `<Image>` uses bilinear interpolation when scaling up
 * small ROS occupancy-grid PNGs (e.g. 75×89 px), blurring wall edges.
 * This hook fetches and integer-replicates small PNGs with nearest-neighbor
 * into a cached PNG data URI, falling back silently to the original URI while
 * loading or if the image is already high-resolution.
 */
export function useCrispMapRaster(
  uri: string | null,
  enabled: boolean,
): string | null {
  const shouldProcess = Platform.OS !== 'web' && enabled && Boolean(uri);
  const [crisp, setCrisp] = useState<{ sourceUri: string; dataUri: string } | null>(() => {
    if (!shouldProcess || !uri) return null;
    const cached = crispRasterCache.get(uri);
    return cached ? { sourceUri: uri, dataUri: cached } : null;
  });

  useEffect(() => {
    if (!shouldProcess || !uri) return;

    const cached = crispRasterCache.get(uri);
    if (cached) {
      setCrisp({ sourceUri: uri, dataUri: cached });
      return;
    }

    let cancelled = false;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;

    void fetch(uri, controller ? { signal: controller.signal } : undefined)
      .then(async (response) => {
        if (!response.ok) return null;
        const buffer = await response.arrayBuffer();
        if (cancelled) return null;
        return upscalePngNearestNeighbor(new Uint8Array(buffer));
      })
      .then((result) => {
        if (cancelled || !result) return;
        cacheCrispUri(uri, result.dataUri);
        setCrisp({ sourceUri: uri, dataUri: result.dataUri });
      })
      .catch(() => {
        // Keep the original URI; Image's own onError handles auth/network retries.
      });

    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [uri, shouldProcess]);

  if (!shouldProcess || !uri) return uri;
  if (crisp && crisp.sourceUri === uri) return crisp.dataUri;
  return crispRasterCache.get(uri) ?? uri;
}
