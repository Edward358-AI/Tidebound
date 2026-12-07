import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const mockTheme = vi.hoisted(() => ({ value: "light" as "light" | "dark" }));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
}));

vi.mock("motion/react", () => ({
  motion: {
    span: ({ children, className }: { children?: ReactNode; className?: string }) => (
      <span className={className}>{children}</span>
    ),
  },
}));

vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({
    resolvedTheme: mockTheme.value,
    toggleTheme: vi.fn(),
    stopAlarms: [],
    dismissedAlerts: [],
    hydrated: true,
  }),
  useActiveSync: () => null,
  useClockNowMs: () => 0,
}));

vi.mock("@/lib/live-data", () => ({
  useLiveData: () => ({
    alerts: [],
    offline: false,
    freshness: "live",
    lastUpdatedAtMs: null,
  }),
}));

vi.mock("./AppShell", () => ({
  AppShell: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("./FreshnessPill", () => ({
  FreshnessPill: () => <span>Live</span>,
}));

vi.mock("./ThemeToggle", () => ({
  ThemeToggle: () => <button type="button">Theme</button>,
}));

import NotFound from "@/app/not-found";

import { BottomNav } from "./BottomNav";
import { BrandMark } from "./BrandMark";
import { Header } from "./Header";

describe("Shell UI, BrandMark, nav consistency, and 404 line colors", () => {
  it("renders mono variant for small <24px BrandMark in light theme and app-icon at 24px+", () => {
    mockTheme.value = "light";
    const smallHtml = renderToStaticMarkup(<BrandMark variant="auto" size={20} />);
    expect(smallHtml).toContain("currentColor");
    expect(smallHtml).not.toContain("#090B0E");

    const normalHtml = renderToStaticMarkup(<BrandMark variant="auto" size={24} />);
    expect(normalHtml).toContain("#090B0E");
  });

  it("unifies /alerts as Advisories across Header and BottomNav while keeping /notifications as Alerts", () => {
    const headerHtml = renderToStaticMarkup(<Header />);
    const bottomHtml = renderToStaticMarkup(<BottomNav />);

    expect(headerHtml).toContain('href="/alerts"');
    expect(headerHtml).toContain("Advisories");
    expect(headerHtml).toContain('href="/notifications"');
    expect(headerHtml).toContain("Alerts");

    expect(bottomHtml).toContain('href="/alerts"');
    expect(bottomHtml).toContain("Advisories");
    expect(bottomHtml).not.toContain(">Alerts<");
  });

  it("uses contrast-adjusted CSS line tokens on 404 NotFound page", () => {
    const html = renderToStaticMarkup(<NotFound />);
    expect(html).toContain("var(--line-yellow,");
    expect(html).not.toContain("background-color:#FFFF33");
  });
});
