import { useEffect, useRef } from "react";
import { flushSync } from "react-dom";

const SEAM_ID = "rudder-theme-wave-seam";
let themeColorCommitSeq = 0;

export function useThemeWave(
  setTheme: (preference: "light" | "system" | "dark") => void,
): (preference: "light" | "system" | "dark") => void {
  const setThemeRef = useRef(setTheme);
  setThemeRef.current = setTheme;
  const cleanupRef = useRef<((skip: boolean, settle: boolean) => void) | null>(null);

  useEffect(() => () => { cleanupRef.current?.(true, true); }, []);

  function applyTheme(preference: "light" | "system" | "dark", settleColor: boolean) {
    if (settleColor && typeof document !== "undefined" && typeof window !== "undefined") {
      const root = document.documentElement;
      const id = String(++themeColorCommitSeq);
      root.dataset.themeColorCommit = id;
      setThemeRef.current(preference);
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (root.dataset.themeColorCommit === id) delete root.dataset.themeColorCommit;
        });
      });
      return;
    }
    setThemeRef.current(preference);
  }

  return (preference) => {
    cleanupRef.current?.(true, false);

    if (
      typeof document === "undefined" ||
      typeof window === "undefined" ||
      typeof document.startViewTransition !== "function" ||
      (preference === "system" &&
        Boolean((window as Window & { desktopShell?: unknown }).desktopShell))
    ) {
      applyTheme(preference, true);
      return;
    }

    const root = document.documentElement;
    const currentIsDark = root.classList.contains("dark");
    const targetIsDark =
      preference === "system"
        ? Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches)
        : preference === "dark";
    const reducedQuery =
      currentIsDark === targetIsDark
        ? null
        : (window.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null);
    if (currentIsDark === targetIsDark || reducedQuery?.matches) {
      applyTheme(preference, true);
      return;
    }

    const direction = targetIsDark ? "bottom-to-top" : "top-to-bottom";
    let cancelled = false;
    let committed = false;
    let listening = false;
    let seamEl: HTMLDivElement | null = null;
    let transition: ViewTransition | null = null;

    const commit = (sync: boolean) => {
      if (committed) return;
      const apply = () => {
        if (committed) return;
        committed = true;
        applyTheme(preference, !sync);
      };
      if (sync) flushSync(apply);
      else apply();
    };

    const skipSafe = () => {
      try { transition?.skipTransition(); } catch { /* ignore */ }
    };

    function onReducedChange(event: MediaQueryListEvent) {
      const reduced =
        typeof event?.matches === "boolean" ? event.matches : Boolean(reducedQuery?.matches);
      if (!cancelled && reduced) finish(true, true);
    }

    function finish(skip: boolean, settle: boolean) {
      if (cancelled) return;
      cancelled = true;
      const wasOwner = cleanupRef.current === finish;
      if (wasOwner) cleanupRef.current = null;
      if (listening) {
        listening = false;
        reducedQuery?.removeEventListener?.("change", onReducedChange);
      }
      seamEl?.remove();
      seamEl = null;
      if (wasOwner && root.dataset.themeWave === direction) delete root.dataset.themeWave;
      if (skip) skipSafe();
      if (settle) commit(false);
    }

    cleanupRef.current = finish;
    root.dataset.themeWave = direction;
    if (typeof reducedQuery?.addEventListener === "function") {
      reducedQuery.addEventListener("change", onReducedChange);
      listening = true;
    }

    try {
      transition = document.startViewTransition(() => {
        if (cancelled) return;
        const latestTargetDark =
          preference === "system" && typeof window.matchMedia === "function"
            ? window.matchMedia("(prefers-color-scheme: dark)").matches
            : targetIsDark;
        const currentDark = root.classList.contains("dark");
        if (currentDark === latestTargetDark || latestTargetDark !== targetIsDark) {
          commit(true);
          finish(true, false);
          return;
        }
        commit(true);
        if (cancelled || !document.body) return;
        document.getElementById(SEAM_ID)?.remove();
        const seam = document.createElement("div");
        seam.id = SEAM_ID;
        seam.setAttribute("aria-hidden", "true");
        document.body.appendChild(seam);
        seamEl = seam;
      });
    } catch {
      finish(false, true);
      return;
    }

    if (!transition || typeof transition.finished?.then !== "function") {
      finish(false, true);
      return;
    }

    const onSettle = () => finish(false, true);
    transition.ready?.then?.(undefined, onSettle);
    transition.updateCallbackDone?.then?.(undefined, onSettle);
    transition.finished.then(onSettle, onSettle);
    if (cancelled) skipSafe();
  };
}
