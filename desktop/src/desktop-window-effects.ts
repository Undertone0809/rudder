import { release } from "node:os";
import type { ComputerUseFeedback } from "./computer-runtime.js";
import type { DesktopAppearance } from "./theme-preference.js";

export type DesktopWindowEffectMode = "opaque" | "transparent" | "transparent_vibrant";

export type DesktopWindowEffectOptions = {
  backgroundColor: string;
  titleBarStyle?: "hiddenInset";
  transparent?: boolean;
  vibrancy?: "under-window";
  visualEffectState?: "active";
  backgroundMaterial?: "acrylic";
};

export type DesktopWindowChromeOptions = {
  frame?: boolean;
  roundedCorners?: boolean;
};

const WINDOWS_TRANSPARENT_WINDOW_BACKGROUND = "#00000000";
export const WINDOWS_DESKTOP_WINDOW_CORNER_RADIUS = 10;

export type DesktopWindowShapeRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type DesktopWindowEffectInput = {
  platform: NodeJS.Platform;
  mode: DesktopWindowEffectMode;
  appearance: DesktopAppearance;
  desktopWindowBackground: Record<DesktopAppearance, string>;
  transparentWindowBackground: Record<DesktopAppearance, string>;
  windowsRelease?: string;
};

export function normalizeDesktopWindowEffectMode(value: string | null | undefined): DesktopWindowEffectMode | null {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "opaque") return "opaque";
  if (normalized === "transparent") return "transparent";
  if (normalized === "transparent_vibrant" || normalized === "transparent-vibrant") return "transparent_vibrant";
  return null;
}

export function resolveDesktopWindowEffectMode(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): DesktopWindowEffectMode {
  const value = env.RUDDER_DESKTOP_WINDOW_EFFECT_MODE
    ?? (platform === "darwin" ? env.RUDDER_DESKTOP_MAC_WINDOW_MODE : undefined);
  const override = normalizeDesktopWindowEffectMode(value);
  if (override) return override;
  return platform === "darwin" || platform === "win32" ? "transparent_vibrant" : "opaque";
}

export function resolveDesktopWindowChromeOptions(platform: NodeJS.Platform): DesktopWindowChromeOptions {
  return platform === "win32" ? { frame: false, roundedCorners: true } : {};
}

export function resolveRoundedWindowShapeRects(
  width: number,
  height: number,
  radius = WINDOWS_DESKTOP_WINDOW_CORNER_RADIUS,
): DesktopWindowShapeRect[] {
  const normalizedWidth = Math.max(0, Math.floor(width));
  const normalizedHeight = Math.max(0, Math.floor(height));
  const normalizedRadius = Math.max(0, Math.floor(radius));
  if (normalizedWidth <= 0 || normalizedHeight <= 0) return [];
  if (normalizedRadius <= 0) {
    return [{ x: 0, y: 0, width: normalizedWidth, height: normalizedHeight }];
  }

  const radiusForBounds = Math.min(
    normalizedRadius,
    Math.floor(normalizedWidth / 2),
    Math.floor(normalizedHeight / 2),
  );
  const rects: DesktopWindowShapeRect[] = [];
  let activeRect: DesktopWindowShapeRect | null = null;

  for (let y = 0; y < normalizedHeight; y += 1) {
    const distanceFromTop = y + 0.5;
    const distanceFromBottom = normalizedHeight - y - 0.5;
    const cornerDistanceY = Math.min(distanceFromTop, distanceFromBottom);
    let inset = 0;

    if (cornerDistanceY < radiusForBounds) {
      const dy = radiusForBounds - cornerDistanceY;
      inset = Math.ceil(radiusForBounds - Math.sqrt((radiusForBounds * radiusForBounds) - (dy * dy)));
    }

    const rowRect = {
      x: inset,
      y,
      width: Math.max(0, normalizedWidth - (inset * 2)),
      height: 1,
    };
    if (rowRect.width <= 0) continue;

    if (activeRect && activeRect.x === rowRect.x && activeRect.width === rowRect.width) {
      activeRect.height += 1;
    } else {
      activeRect = rowRect;
      rects.push(activeRect);
    }
  }

  return rects;
}

export function resolveDesktopWindowBackgroundColorForEffect({
  mode,
  appearance,
  desktopWindowBackground,
  transparentWindowBackground,
}: Pick<DesktopWindowEffectInput, "mode" | "appearance" | "desktopWindowBackground" | "transparentWindowBackground">): string {
  return mode === "opaque"
    ? desktopWindowBackground[appearance]
    : transparentWindowBackground[appearance];
}

export function resolveDesktopWindowEffects({
  platform,
  mode,
  appearance,
  desktopWindowBackground,
  transparentWindowBackground,
  windowsRelease = release(),
}: DesktopWindowEffectInput): DesktopWindowEffectOptions {
  const titleBarStyle = platform === "darwin" ? "hiddenInset" : undefined;
  const transparentBackground = transparentWindowBackground[appearance];
  if (mode === "transparent") {
    return {
      ...(titleBarStyle ? { titleBarStyle } : {}),
      transparent: true,
      backgroundColor: platform === "win32" ? WINDOWS_TRANSPARENT_WINDOW_BACKGROUND : transparentBackground,
    };
  }
  if (mode === "transparent_vibrant") {
    if (platform === "win32") {
      // DWM materials require Windows 11 22H2 and a non-layered host window.
      // A transparent Electron host exposes sharp wallpaper instead of acrylic.
      const build = Number(windowsRelease.split(".")[2]);
      if (build >= 22621) {
        return { backgroundColor: WINDOWS_TRANSPARENT_WINDOW_BACKGROUND, backgroundMaterial: "acrylic" };
      }
      return { backgroundColor: desktopWindowBackground[appearance] };
    }
    if (platform === "darwin") {
      return {
        titleBarStyle: "hiddenInset",
        transparent: true,
        backgroundColor: transparentBackground,
        vibrancy: "under-window",
        visualEffectState: "active",
      };
    }
    return {
      transparent: true,
      backgroundColor: transparentBackground,
    };
  }
  return {
    ...(titleBarStyle ? { titleBarStyle } : {}),
    backgroundColor: desktopWindowBackground[appearance],
    ...(platform === "darwin" ? { vibrancy: "under-window", visualEffectState: "active" } : {}),
  };
}

export const COMPUTER_USE_FEEDBACK_TITLE = "Rudder Computer Use feedback";

const FEEDBACK_DURATION_MS = 950;

export function createComputerUseFeedbackWindow(
  BrowserWindow: typeof Electron.BrowserWindow,
  screen: Electron.Screen,
) {
  let window: Electron.BrowserWindow | null = null;
  let ready: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeRun: string | undefined;
  let sequence = 0;

  function hide(runId?: string) {
    if (runId !== undefined && runId !== activeRun) return;
    sequence += 1;
    activeRun = undefined;
    clearTimeout(timer);
    window?.hide();
  }

  function close() {
    hide();
    const oldWindow = window;
    window = null;
    ready = null;
    oldWindow?.destroy();
  }

  async function show(
    runId: string,
    { windowId, bounds, cursor }: ComputerUseFeedback,
    isCurrent: () => boolean,
  ) {
    const display = screen.getDisplayMatching(bounds).bounds;
    if (bounds.x < display.x || bounds.y < display.y
      || bounds.x + bounds.width > display.x + display.width
      || bounds.y + bounds.height > display.y + display.height) {
      hide();
      return;
    }

    const request = ++sequence;
    if (!window) {
      const overlay = new BrowserWindow({
        ...bounds,
        title: COMPUTER_USE_FEEDBACK_TITLE,
        frame: false,
        transparent: true,
        focusable: false,
        resizable: false,
        hasShadow: false,
        skipTaskbar: true,
        show: false,
        backgroundColor: "#00000000",
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      overlay.setIgnoreMouseEvents(true);
      overlay.on("page-title-updated", (event) => event.preventDefault());
      overlay.once("closed", () => {
        if (window !== overlay) return;
        window = null;
        ready = null;
      });
      window = overlay;
      ready = overlay.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(COMPUTER_USE_FEEDBACK_HTML)}`);
    }

    const overlay = window;
    try {
      await ready;
      if (request !== sequence || overlay.isDestroyed() || !isCurrent()) return;
      overlay.setOpacity(0);
      await overlay.webContents.executeJavaScript(`window.rudderComputerFeedback(${JSON.stringify({ cursor, pulse: cursor !== null })})`);
      if (request !== sequence || overlay.isDestroyed() || !isCurrent()) return;
      overlay.setBounds(bounds, false);
      overlay.showInactive();
      // Keep other applications' windows in front of the target in their original order.
      overlay.moveAbove(`window:${windowId}:0`);
      overlay.setOpacity(1);
      clearTimeout(timer);
      activeRun = runId;
      timer = setTimeout(() => hide(runId), FEEDBACK_DURATION_MS);
      timer.unref();
    } catch {
      if (request === sequence) close();
    }
  }

  function windowId() {
    const value = window?.getMediaSourceId().split(":")[1];
    return value === undefined ? undefined : Number(value);
  }

  return { show, hide, close, windowId };
}

/**
 * Standalone visual surface for Rudder Computer Use target-window feedback.
 *
 * Exported interface:
 * - `COMPUTER_USE_FEEDBACK_HTML`: string containing a self-contained HTML5 document
 *   with inline CSS, inline SVG geometry, and an inline main-world script exposing:
 *   `window.rudderComputerFeedback({ cursor: { x: number, y: number } | null, pulse: boolean }): void`
 *
 * Assumptions:
 * - Hosted in a transparent, non-activating Electron BrowserWindow whose content
 *   rectangle matches the target window bounds with `(0, 0)` at the top-left corner.
 * - The trusted main process invokes `window.rudderComputerFeedback(...)` in the
 *   main world once per action and owns showing, hiding, and destroying the window
 *   (no JS lifecycle timers or IPC messaging are used here).
 * - Static CSP blocks all external resources and permits only the bundled `<style>`
 *   and `<script>` blocks via a fixed static nonce (avoiding `'unsafe-inline'` dev
 *   console noise); cursor placement updates CSSOM `element.style.transform` directly.
 * - Pointer coordinates are clamped to the current viewport rectangle (and re-clamped
 *   on resize without replaying a pulse); `prefers-reduced-motion: reduce` replaces
 *   motion/scale pulse animations with a brief stationary opacity ring fade.
 */
export const COMPUTER_USE_FEEDBACK_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-rudderFeedback2026v1'; script-src 'nonce-rudderFeedback2026v1'; base-uri 'none'; form-action 'none'; object-src 'none'">
  <style nonce="rudderFeedback2026v1">
    html,
    body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: transparent;
      pointer-events: none;
      user-select: none;
      -webkit-user-select: none;
    }

    .frame {
      position: fixed;
      inset: 0;
      pointer-events: none;
      opacity: 0;
      visibility: hidden;
    }

    .frame.is-visible {
      opacity: 1;
      visibility: visible;
    }

    .ring {
      position: absolute;
      inset: 0;
      box-sizing: border-box;
      border-radius: min(10px, 18.75vmin);
      box-shadow:
        inset 0 0 0 1px rgba(10, 35, 39, 0.44),
        inset 0 0 0 3px rgba(208, 159, 71, 0.88),
        inset 0 0 0 4px rgba(10, 35, 39, 0.24),
        inset 0 0 12px 0 rgba(208, 159, 71, 0.12);
      pointer-events: none;
    }

    .frame.is-animating .ring {
      animation: ring-edge-glow 420ms ease-out 1 both;
    }

    @keyframes ring-edge-glow {
      from {
        box-shadow:
          inset 0 0 0 1px rgba(10, 35, 39, 0.28),
          inset 0 0 0 3px rgba(208, 159, 71, 0.44),
          inset 0 0 0 4px rgba(10, 35, 39, 0.14),
          inset 0 0 6px 0 rgba(208, 159, 71, 0.04);
      }

      to {
        box-shadow:
          inset 0 0 0 1px rgba(10, 35, 39, 0.44),
          inset 0 0 0 3px rgba(208, 159, 71, 0.88),
          inset 0 0 0 4px rgba(10, 35, 39, 0.24),
          inset 0 0 12px 0 rgba(208, 159, 71, 0.12);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .frame.is-animating .ring {
        animation: none;
      }
    }

    .corner {
      position: absolute;
      width: min(24px, 45vmin);
      height: min(24px, 45vmin);
      display: block;
      pointer-events: none;
    }

    .corner--tl {
      top: 0;
      left: 0;
    }

    .corner--tr {
      top: 0;
      right: 0;
      transform: scaleX(-1);
    }

    .corner--bl {
      bottom: 0;
      left: 0;
      transform: scaleY(-1);
    }

    .corner--br {
      bottom: 0;
      right: 0;
      transform: scale(-1, -1);
    }

    .cursor {
      position: fixed;
      top: 0;
      left: 0;
      width: 0;
      height: 0;
      pointer-events: none;
      opacity: 0;
      visibility: hidden;
      will-change: transform;
    }

    .cursor.is-visible {
      opacity: 1;
      visibility: visible;
    }

    .pulse-ring,
    .pulse-core {
      position: absolute;
      top: 0;
      left: 0;
      border-radius: 50%;
      opacity: 0;
      pointer-events: none;
      will-change: transform, opacity;
    }

    .pulse-ring {
      width: 34px;
      height: 34px;
      box-sizing: border-box;
      border: 2px solid rgba(235, 198, 117, 0.96);
      box-shadow:
        0 0 0 1px rgba(9, 34, 38, 0.52),
        inset 0 0 0 1px rgba(9, 34, 38, 0.34);
      transform: translate(-50%, -50%) scale(0.28);
    }

    .pulse-core {
      width: 10px;
      height: 10px;
      background: rgba(236, 200, 120, 0.62);
      box-shadow: 0 0 0 1px rgba(9, 34, 38, 0.44);
      transform: translate(-50%, -50%) scale(0.45);
    }

    .cursor-arrow {
      position: absolute;
      top: -4px;
      left: -4px;
      width: 32px;
      height: 32px;
      display: block;
      pointer-events: none;
      transform-origin: 4px 4px;
      filter: drop-shadow(0 1.5px 2.5px rgba(5, 20, 23, 0.36));
    }

    .cursor.is-pulsing .pulse-ring {
      animation: rudder-pulse-ring 340ms cubic-bezier(0.18, 0.88, 0.32, 1) 1 forwards;
    }

    .cursor.is-pulsing .pulse-core {
      animation: rudder-pulse-core 210ms ease-out 1 forwards;
    }

    .cursor.is-pulsing .cursor-arrow {
      animation: rudder-arrow-tap 210ms cubic-bezier(0.22, 1, 0.36, 1) 1;
    }

    @keyframes rudder-pulse-ring {
      0% {
        opacity: 0.96;
        transform: translate(-50%, -50%) scale(0.28);
      }
      25% {
        opacity: 0.88;
      }
      100% {
        opacity: 0;
        transform: translate(-50%, -50%) scale(1);
      }
    }

    @keyframes rudder-pulse-core {
      0% {
        opacity: 0.92;
        transform: translate(-50%, -50%) scale(0.45);
      }
      100% {
        opacity: 0;
        transform: translate(-50%, -50%) scale(1.2);
      }
    }

    @keyframes rudder-arrow-tap {
      0% {
        transform: scale(1);
      }
      32% {
        transform: scale(0.91);
      }
      100% {
        transform: scale(1);
      }
    }

    @keyframes rudder-pulse-reduced {
      0% {
        opacity: 0.86;
      }
      55% {
        opacity: 0.68;
      }
      100% {
        opacity: 0;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .pulse-ring {
        transform: translate(-50%, -50%) scale(0.62);
      }

      .cursor.is-pulsing .pulse-ring {
        animation: rudder-pulse-reduced 240ms ease-out 1 forwards;
      }

      .cursor.is-pulsing .pulse-core,
      .cursor.is-pulsing .cursor-arrow {
        animation: none;
      }
    }
  </style>
</head>
<body>
  <div id="frame" class="frame" aria-hidden="true">
    <div class="ring"></div>
    <svg class="corner corner--tl" viewBox="0 0 24 24" fill="none" focusable="false" aria-hidden="true">
      <path d="M 20 2 L 10 2 A 8 8 0 0 0 2 10 L 2 20" stroke="#0a2e33" stroke-opacity="0.72" stroke-width="4" stroke-linecap="round"/>
      <path d="M 20 2 L 10 2 A 8 8 0 0 0 2 10 L 2 20" stroke="#e6c06d" stroke-width="2.3" stroke-linecap="round"/>
      <path d="M 16 2 L 10 2 A 8 8 0 0 0 2 10 L 2 16" stroke="#faebb8" stroke-opacity="0.62" stroke-width="0.9" stroke-linecap="round"/>
    </svg>
    <svg class="corner corner--tr" viewBox="0 0 24 24" fill="none" focusable="false" aria-hidden="true">
      <path d="M 20 2 L 10 2 A 8 8 0 0 0 2 10 L 2 20" stroke="#0a2e33" stroke-opacity="0.72" stroke-width="4" stroke-linecap="round"/>
      <path d="M 20 2 L 10 2 A 8 8 0 0 0 2 10 L 2 20" stroke="#e6c06d" stroke-width="2.3" stroke-linecap="round"/>
      <path d="M 16 2 L 10 2 A 8 8 0 0 0 2 10 L 2 16" stroke="#faebb8" stroke-opacity="0.62" stroke-width="0.9" stroke-linecap="round"/>
    </svg>
    <svg class="corner corner--bl" viewBox="0 0 24 24" fill="none" focusable="false" aria-hidden="true">
      <path d="M 20 2 L 10 2 A 8 8 0 0 0 2 10 L 2 20" stroke="#0a2e33" stroke-opacity="0.72" stroke-width="4" stroke-linecap="round"/>
      <path d="M 20 2 L 10 2 A 8 8 0 0 0 2 10 L 2 20" stroke="#e6c06d" stroke-width="2.3" stroke-linecap="round"/>
      <path d="M 16 2 L 10 2 A 8 8 0 0 0 2 10 L 2 16" stroke="#faebb8" stroke-opacity="0.62" stroke-width="0.9" stroke-linecap="round"/>
    </svg>
    <svg class="corner corner--br" viewBox="0 0 24 24" fill="none" focusable="false" aria-hidden="true">
      <path d="M 20 2 L 10 2 A 8 8 0 0 0 2 10 L 2 20" stroke="#0a2e33" stroke-opacity="0.72" stroke-width="4" stroke-linecap="round"/>
      <path d="M 20 2 L 10 2 A 8 8 0 0 0 2 10 L 2 20" stroke="#e6c06d" stroke-width="2.3" stroke-linecap="round"/>
      <path d="M 16 2 L 10 2 A 8 8 0 0 0 2 10 L 2 16" stroke="#faebb8" stroke-opacity="0.62" stroke-width="0.9" stroke-linecap="round"/>
    </svg>
  </div>
  <div id="cursor" class="cursor" aria-hidden="true">
    <div class="pulse-ring"></div>
    <div class="pulse-core"></div>
    <svg class="cursor-arrow" viewBox="0 0 32 32" width="32" height="32" fill="none" focusable="false" aria-hidden="true">
      <path d="M 4 4 Q 14.1 7.9 23.5 13.2 Q 18.4 13.5 13.6 15.2 Q 11.05 19.75 9.8 24.8 Q 6.1 14.6 4 4 Z" stroke="#071e22" stroke-opacity="0.82" stroke-width="3.6" stroke-linejoin="round"/>
      <path d="M 4 4 Q 14.1 7.9 23.5 13.2 Q 18.4 13.5 13.6 15.2 Z" fill="#19636b"/>
      <path d="M 4 4 L 13.6 15.2 Q 11.05 19.75 9.8 24.8 Q 6.1 14.6 4 4 Z" fill="#0d383e"/>
      <path d="M 5.6 5.8 L 13.5 15.1" stroke="#f3d58e" stroke-opacity="0.78" stroke-width="0.95" stroke-linecap="round"/>
      <path d="M 4 4 Q 14.1 7.9 23.5 13.2 Q 18.4 13.5 13.6 15.2 Q 11.05 19.75 9.8 24.8 Q 6.1 14.6 4 4 Z" stroke="#e5bf6c" stroke-width="1.5" stroke-linejoin="round"/>
    </svg>
  </div>
  <script nonce="rudderFeedback2026v1">
    (() => {
      const frameEl = document.getElementById("frame");
      const cursorEl = document.getElementById("cursor");
      let lastPoint = null;

      const clampCoordinate = (value, max) => {
        if (value <= 0) return 0;
        if (max > 0 && value > max) return max;
        return value;
      };

      const applyCursorPosition = (point) => {
        if (!cursorEl) return;
        const width = document.documentElement.clientWidth || window.innerWidth || 0;
        const height = document.documentElement.clientHeight || window.innerHeight || 0;
        const x = clampCoordinate(point.x, width);
        const y = clampCoordinate(point.y, height);
        cursorEl.style.transform = "translate3d(" + x + "px, " + y + "px, 0)";
      };

      window.addEventListener(
        "resize",
        () => {
          if (lastPoint) {
            applyCursorPosition(lastPoint);
          }
        },
        { passive: true },
      );

      window.rudderComputerFeedback = (payload) => {
        if (frameEl) {
          if (!frameEl.classList.contains("is-visible")) {
            frameEl.classList.add("is-visible");
          }
          frameEl.classList.remove("is-animating");
          void frameEl.offsetWidth;
          frameEl.classList.add("is-animating");
        }

        if (!cursorEl) return;

        const point = payload && typeof payload === "object" ? payload.cursor : null;
        const hasPoint =
          point !== null &&
          typeof point === "object" &&
          Number.isFinite(point.x) &&
          Number.isFinite(point.y);

        if (!hasPoint) {
          lastPoint = null;
          cursorEl.classList.remove("is-visible", "is-pulsing");
          return;
        }

        lastPoint = { x: point.x, y: point.y };
        applyCursorPosition(lastPoint);
        cursorEl.classList.add("is-visible");
        cursorEl.classList.remove("is-pulsing");

        if (Boolean(payload && payload.pulse)) {
          void cursorEl.offsetWidth;
          cursorEl.classList.add("is-pulsing");
        }
      };
    })();
  </script>
</body>
</html>
`;
