type Handler = (error: unknown, isFatal?: boolean) => void;
export interface ErrorUtilsLike {
  getGlobalHandler?: () => Handler | undefined;
  setGlobalHandler: (handler: Handler) => void;
}

let mounted = false;

/** The first screen is up: from here on a JavaScript error must not close the app. */
export function markAppMounted(): void {
  mounted = true;
}

/**
 * In a release build React Native closes the app on any JavaScript error nobody caught (a tap handler, a timer, a live
 * event). Here such an error is written to the log and the app stays on its screen; render errors go to the error
 * boundaries. Before the first screen is up the original handler still runs, so a broken start is not a blank screen.
 * Development keeps the red box.
 */
export function installCrashGuard(
  utils: ErrorUtilsLike | undefined,
  options: { dev: boolean; onError?: (error: unknown) => void },
): void {
  if (!utils || options.dev) return;
  const original = utils.getGlobalHandler?.();
  utils.setGlobalHandler((error, isFatal) => {
    if (!mounted) {
      original?.(error, isFatal);
      return;
    }
    console.warn('[crashGuard] Uncaught error:', error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ''}` : String(error));
    try {
      options.onError?.(error);
    } catch {
      // Telling the person must never be the next crash.
    }
  });
}
