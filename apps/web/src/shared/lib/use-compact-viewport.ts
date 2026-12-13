import { useSyncExternalStore } from "react";

function viewportPreference(query: string) {
  function subscribe(onChange: () => void) {
    const media = window.matchMedia?.(query);
    media?.addEventListener("change", onChange);
    return () => media?.removeEventListener("change", onChange);
  }

  function matches() {
    return Boolean(window.matchMedia?.(query).matches);
  }

  return function useViewportPreference() {
    return useSyncExternalStore(subscribe, matches, () => false);
  };
}

// Match max-compact utilities, including the desktop layout at exactly 760 px.
export const useCompactViewport = viewportPreference("(width < 760px)");
export const useSystemReducedMotion = viewportPreference("(prefers-reduced-motion: reduce)");
