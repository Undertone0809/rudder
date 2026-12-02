import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const motionCss = readFileSync(new URL("../motion.css", import.meta.url), "utf8");

describe("Motion V1 CSS", () => {
  it("defines reusable motion patterns for new components", () => {
    expect(motionCss).toContain("--motion-distance-small: 4px");
    expect(motionCss).toContain("--motion-distance-medium: 8px");
    expect(motionCss).toContain("--motion-blur-soft: 2px");
    expect(motionCss).toContain(".motion-surface-pop");
    expect(motionCss).toContain(".motion-panel-reveal");
    expect(motionCss).toContain(".motion-resize");
    expect(motionCss).toContain(".motion-comment-composer-height");
    expect(motionCss).toContain(".motion-tooltip");
    expect(motionCss).toContain(".motion-accordion-content");
    expect(motionCss).toContain(".motion-skeleton");
    expect(motionCss).toContain(".motion-content-reveal");
  });

  it("disables reusable structural motion when reduced motion is requested", () => {
    expect(motionCss).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.motion-surface-pop[\s\S]*?animation: none !important/);
    expect(motionCss).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.motion-resize[\s\S]*?transition: none !important/);
    expect(motionCss).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.motion-comment-composer-height[\s\S]*?transition: none !important/);
    expect(motionCss).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.motion-skeleton[\s\S]*?animation: none !important/);
  });

  it("scopes the theme wave to active theme transitions and hides the seam in reduced motion", () => {
    expect(motionCss).toContain('html[data-theme-wave="bottom-to-top"]::view-transition-new(root)');
    expect(motionCss).toContain('html[data-theme-wave="top-to-bottom"]::view-transition-new(root)');
    expect(motionCss).toContain("animation-timing-function: var(--motion-ease-standard)");
    expect(motionCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*html\[data-theme-wave\][\s\S]*?#rudder-theme-wave-seam\s*\{[^}]*display: none/,
    );
  });

  it("moves top-side popovers upward as they open and preserves an exit animation", () => {
    expect(motionCss).toContain('.motion-surface-pop[data-side="top"]');
    expect(motionCss).toContain("@keyframes rudder-surface-pop-in-top");
    expect(motionCss).toContain("@keyframes rudder-surface-pop-out-top");
    expect(motionCss).toMatch(
      /@keyframes rudder-surface-pop-in-top[\s\S]*?translateY\(var\(--motion-distance-small\)\)[\s\S]*?translateY\(0\)/,
    );
  });

  it("defines reduced-motion fallbacks for repeated product motion", () => {
    expect(motionCss).toContain("@media (prefers-reduced-motion: reduce)");
    expect(motionCss).toContain(".motion-live-surface::before");
    expect(motionCss).toContain('.motion-kanban-card[data-live="true"]');
    expect(motionCss).toContain(".motion-chat-composer-menu-pop");
    expect(motionCss).toContain(".motion-chat-empty-heading");
    expect(motionCss).toContain(".motion-chat-empty-recent-conversations");
    expect(motionCss).toMatch(/\.motion-chat-ask-user-answer-pop,[\s\S]*?animation: none !important/);
    expect(motionCss).toMatch(/\.motion-chat-empty-recent-conversations,[\s\S]*?animation: none !important/);
    expect(motionCss).toMatch(/\.motion-chat-empty-recent-conversations,[\s\S]*?transition: none !important/);
    expect(motionCss).toContain(".motion-organization-menu-pop");
    expect(motionCss).toContain(".motion-disclosure-enter");
    expect(motionCss).toContain(".motion-rail-active-indicator");
    expect(motionCss).toContain(".motion-context-active-indicator");
    expect(motionCss).toContain("animation: none !important");
    expect(motionCss).toContain("transition: none !important");
  });

  it("keeps live surface motion on the border instead of the card center", () => {
    const liveSurfaceRing =
      motionCss.match(/\.motion-live-surface::before \{[\s\S]*?\n\}/)?.[0] ?? "";

    expect(liveSurfaceRing).toContain("inset: -1px");
    expect(liveSurfaceRing).toContain("padding: 2px");
    expect(liveSurfaceRing).toContain("conic-gradient");
    expect(liveSurfaceRing).toContain("from var(--motion-live-surface-angle)");
    expect(liveSurfaceRing).toContain("-webkit-mask-composite: xor");
    expect(liveSurfaceRing).toContain("mask-composite: exclude");
    expect(liveSurfaceRing).not.toContain("radial-gradient");
    expect(liveSurfaceRing).not.toContain("background: color-mix");

    const liveSurfaceKeyframes = motionCss.match(/@keyframes rudder-live-surface \{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(liveSurfaceKeyframes).toContain("--motion-live-surface-angle: 360deg");
    expect(liveSurfaceKeyframes).not.toContain("transform:");
  });

  it("defines one-loop toast countdown motion with a reduced-motion fallback", () => {
    const countdownRing =
      motionCss.match(/\.motion-toast-countdown::before \{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(countdownRing).toContain("conic-gradient");
    expect(countdownRing).toContain("var(--motion-toast-countdown-duration)");
    expect(countdownRing).toContain("var(--motion-toast-countdown-elapsed, 0ms)");
    expect(countdownRing).toContain("rudder-toast-countdown");
    expect(countdownRing).not.toContain("infinite");
    expect(motionCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.motion-toast-countdown::before,[\s\S]*?animation: none !important/,
    );
  });

  it("defines a focused pop animation for chat composer menus", () => {
    expect(motionCss).toContain("@keyframes rudder-chat-composer-menu-pop");
    expect(motionCss).toContain("@keyframes rudder-chat-composer-menu-item-enter");
    expect(motionCss).toContain("[data-chat-composer-menu-item]");
    expect(motionCss).toContain("clip-path: inset(18% 12% 0 12% round var(--radius-lg))");
    expect(motionCss).toContain("transform-origin: bottom center");
  });

  it("animates Issue proposal compact and card states with a reduced-motion fallback", () => {
    expect(motionCss).toMatch(
      /\.chat-proposal-compact \{[\s\S]*?animation: rudder-proposal-compact-in/,
    );
    expect(motionCss).toMatch(
      /\.chat-review-block--inline \{[\s\S]*?animation: rudder-proposal-card-in/,
    );
    expect(motionCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.chat-proposal-compact,[\s\S]*?\.chat-review-block--inline,[\s\S]*?animation: none !important/,
    );
  });

  it("defines an enter animation for draft chat heading changes", () => {
    expect(motionCss).toContain(".motion-chat-empty-heading");
    expect(motionCss).toContain("@keyframes rudder-chat-empty-heading-enter");
    expect(motionCss).toContain("filter: blur(3px)");
  });

  it("defines a reduced-motion two-step transition for chat prompt choices", () => {
    expect(motionCss).toContain(".motion-chat-prompt-flow");
    expect(motionCss).toContain(".t-page-slide");
    expect(motionCss).toContain(".t-stagger-line--4");
    expect(motionCss).toContain("grid-template-rows: 0fr");
    expect(motionCss).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.t-stagger-line,[\s\S]*?\.t-page-slide \.t-page,[\s\S]*?animation: none !important/);
    expect(motionCss).toMatch(/\.motion-chat-prompt-flow,\n\s+\.t-page-slide \.t-page,\n\s+\.t-stagger-line,[\s\S]*?transition: none !important/);
  });

  it("defines an enter animation for recent conversations when project context changes", () => {
    expect(motionCss).toContain('.motion-chat-empty-recent-conversations[data-state="open"]');
    expect(motionCss).toContain("@keyframes rudder-chat-empty-recent-project-enter");
    expect(motionCss).toContain("animation: rudder-chat-empty-recent-project-enter");
    expect(motionCss).toContain("filter: blur(2px)");
  });

  it("defines a submitted-answer pop for ask_user responses", () => {
    expect(motionCss).toContain(".motion-chat-ask-user-answer-pop");
    expect(motionCss).toContain("@keyframes rudder-chat-ask-user-answer-pop");
    expect(motionCss).toContain("transform-origin: bottom right");
    expect(motionCss).toContain("translate3d(18px, 28px, 0) scale(0.94)");
    expect(motionCss).toContain("scale(1.018)");
  });

  it("defines sliding active indicators for navigation surfaces", () => {
    expect(motionCss).toContain(".motion-rail-nav");
    expect(motionCss).toContain("--motion-rail-active-index");
    expect(motionCss).toContain(".motion-context-nav");
    expect(motionCss).toContain("--motion-context-active-index");
    expect(motionCss).toContain(".motion-context-nav--agent-list");
    expect(motionCss).toContain(".motion-context-nav--project-card-list");
    expect(motionCss).toContain("transform var(--motion-duration-standard) var(--motion-ease-enter)");
  });

  it("highlights kanban card borders on hover and keyboard focus", () => {
    expect(motionCss).toContain(".motion-kanban-card:is(:hover, :focus-within)");
    expect(motionCss).toContain("border-color: color-mix(in oklab, var(--accent-base) 58%, var(--border))");
    expect(motionCss).toContain("inset 0 0 0 1px color-mix(in oklab, var(--accent-base) 34%, transparent)");
  });

  it("defines a pop animation for organization menu disclosure", () => {
    expect(motionCss).toContain("@keyframes rudder-organization-menu-pop");
    expect(motionCss).toContain("@keyframes rudder-organization-menu-close");
    expect(motionCss).toContain("@keyframes rudder-organization-menu-item-enter");
    expect(motionCss).toContain("[data-org-menu-item]");
    expect(motionCss).toContain("--motion-org-menu-item-delay");
    expect(motionCss).toContain("clip-path: inset(0 16% 100% 0 round var(--radius-md))");
  });

  it("defines entity hover preview motion with reduced-motion coverage", () => {
    expect(motionCss).toContain(".motion-entity-preview-pop");
    expect(motionCss).toContain('@keyframes rudder-entity-preview-pop');
    expect(motionCss).toContain('@keyframes rudder-entity-preview-close');
    expect(motionCss).toContain('.rudder-entity-preview-card.motion-entity-preview-pop:is([data-state="delayed-open"], [data-state="instant-open"])');
    expect(motionCss).toContain('.rudder-entity-preview-card.motion-entity-preview-pop[data-state="closed"]');
    expect(motionCss).toContain(".rudder-entity-preview-wrap:is(:hover, :focus-within)");
    expect(motionCss).toContain('.rudder-entity-preview-wrap > :is(a, button, [role="button"]):focus-visible');
    expect(motionCss).toMatch(/\.motion-entity-preview-pop,[\s\S]*?animation: none !important/);
    expect(motionCss).toMatch(/\.motion-entity-preview-pop,[\s\S]*?transition: none !important/);
    expect(motionCss).toMatch(/\.motion-entity-preview-pop,[\s\S]*?filter: none !important/);
  });

  it("moves Markdown block actions with motion tokens and a reduced-motion fallback", () => {
    expect(motionCss).toMatch(
      /\.motion-markdown-block-hover \{[\s\S]*?transform var\(--motion-duration-instant\) var\(--motion-ease-enter\)/,
    );
    expect(motionCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.motion-markdown-block-hover,[\s\S]*?transition: none !important/,
    );
  });

  it("defines motion for transcript disclosure controls", () => {
    expect(motionCss).toContain(".motion-disclosure-enter");
    expect(motionCss).toContain(".motion-disclosure-icon");
    expect(motionCss).toContain("@keyframes rudder-disclosure-enter");
    expect(motionCss).toContain("clip-path: inset(0 0 100% 0 round var(--radius-md))");
    expect(motionCss).toContain('.motion-disclosure-icon[data-state="open"]');
  });

  it("defines fixed-width reduced-motion text dots", () => {
    expect(motionCss).toContain(".rudder-text-dots__dots");
    expect(motionCss).toContain("grid-template-columns: repeat(3, 0.34em)");
    expect(motionCss).toContain("color: currentColor");
    expect(motionCss).toContain("@keyframes rudder-text-dots-pulse");
    expect(motionCss).toContain(".rudder-text-dots__dot");
    expect(motionCss).toContain("opacity: 1");
  });
});
