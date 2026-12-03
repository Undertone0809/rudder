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

export const COMPUTER_USE_FEEDBACK_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-rudderComputerFeedbackNonce1'; script-src 'nonce-rudderComputerFeedbackNonce1'; base-uri 'none'; form-action 'none'; object-src 'none'">
  <style nonce="rudderComputerFeedbackNonce1">
    html, body {
      margin: 0;
      width: 100%; height: 100%;
      overflow: hidden;
      background: transparent;
      pointer-events: none; user-select: none;
    }
    .frame { position: fixed; inset: 0; overflow: hidden; pointer-events: none; }
    .ring {
      position: absolute; inset: 1px; box-sizing: border-box; border-radius: 10px;
      border: 1.5px solid rgba(206, 165, 94, 0.82);
      box-shadow: 0 0 0 1px rgba(13, 42, 46, 0.28), inset 0 0 0 1px rgba(244, 222, 174, 0.2), inset 0 0 10px rgba(206, 165, 94, 0.12);
      opacity: 0; visibility: hidden;
    }
    .ring.visible { opacity: 0.92; visibility: visible; }
    .ring.glow { animation: ring-edge-glow 420ms cubic-bezier(0.22, 1, 0.36, 1) both; }
    .cursor {
      position: absolute; left: 0; top: 0; width: 24px; height: 24px;
      opacity: 0; visibility: hidden; transform-origin: 0 0;
    }
    .cursor.visible { opacity: 1; visibility: visible; }
    .cursor.pulse { animation: cursor-tap 260ms cubic-bezier(0.22, 1, 0.36, 1); }
    .cursor::before {
      content: ""; position: absolute; left: -13px; top: -13px; width: 26px; height: 26px;
      box-sizing: border-box; border-radius: 50%;
      border: 1.5px solid rgba(218, 178, 106, 0.9);
      background: radial-gradient(circle, rgba(22, 78, 84, 0.28) 0%, rgba(218, 178, 106, 0.08) 65%, transparent 100%);
      opacity: 0; transform: scale(0.32);
    }
    .cursor.pulse::before { animation: cursor-pulse 360ms cubic-bezier(0.22, 1, 0.36, 1) forwards; }
    .cursor svg {
      display: block; width: 24px; height: 24px; overflow: visible;
      transform: translate(-1px, -1px);
      filter: drop-shadow(0 2px 5px rgba(8, 24, 26, 0.42));
    }
    @keyframes ring-edge-glow {
      0% { opacity: 0.58; border-color: rgba(232, 198, 134, 0.92); box-shadow: 0 0 0 1px rgba(13, 42, 46, 0.32), inset 0 0 0 1px rgba(250, 232, 190, 0.36), inset 0 0 18px rgba(214, 172, 98, 0.26); }
      38% { opacity: 1; border-color: rgba(240, 210, 150, 0.96); box-shadow: 0 0 0 1px rgba(13, 42, 46, 0.36), inset 0 0 0 1px rgba(252, 236, 198, 0.44), inset 0 0 22px rgba(214, 172, 98, 0.3); }
      100% { opacity: 0.92; border-color: rgba(206, 165, 94, 0.82); box-shadow: 0 0 0 1px rgba(13, 42, 46, 0.28), inset 0 0 0 1px rgba(244, 222, 174, 0.2), inset 0 0 10px rgba(206, 165, 94, 0.12); }
    }
    @keyframes cursor-tap {
      0%, 100% { transform: scale(1); }
      32% { transform: scale(0.91); }
    }
    @keyframes cursor-pulse {
      0% { opacity: 0.85; transform: scale(0.32); }
      35% { opacity: 0.72; transform: scale(0.95); }
      100% { opacity: 0; transform: scale(1.55); }
    }
    @media (prefers-reduced-motion: reduce) {
      .ring, .cursor { transition: opacity 140ms ease, visibility 140ms ease; }
      .ring.glow, .cursor.pulse, .cursor.pulse::before { animation: none; }
      .cursor.pulse::before { opacity: 0; }
    }
  </style>
</head>
<body>
  <div class="frame" aria-hidden="true">
    <div class="ring"></div>
    <div class="cursor">
      <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
        <path d="M1 1 L19.5 11.5 L11 13 Z" fill="#1a5359"/>
        <path d="M1 1 L11 13 L7 21.5 Z" fill="#0d2e33"/>
        <path d="M1 1 L19.5 11.5 L11 13 L7 21.5 Z" fill="none" stroke="#d8b26a" stroke-width="1.35" stroke-linejoin="round"/>
        <path d="M2.5 2.7 L11 13" stroke="#ecd29a" stroke-width="0.7" stroke-opacity="0.65"/>
      </svg>
    </div>
  </div>
  <script nonce="rudderComputerFeedbackNonce1">
    (function () {
      'use strict';
      const frame = document.querySelector('.frame');
      const ring = document.querySelector('.ring');
      const cursor = document.querySelector('.cursor');
      window.rudderComputerFeedback = function (payload) {
        const next = payload || {};
        const pt = next.cursor;
        const hasPoint = Boolean(pt && typeof pt.x === 'number' && typeof pt.y === 'number' && isFinite(pt.x) && isFinite(pt.y));
        ring.classList.remove('glow');
        cursor.classList.remove('pulse');
        void frame.offsetWidth;
        ring.classList.add('visible', 'glow');
        if (hasPoint) {
          cursor.style.left = pt.x + 'px';
          cursor.style.top = pt.y + 'px';
          cursor.classList.add('visible');
          if (next.pulse) cursor.classList.add('pulse');
        } else {
          cursor.classList.remove('visible');
        }
      };
    })();
  </script>
</body>
</html>`;
