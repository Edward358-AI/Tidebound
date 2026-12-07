import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
  LayoutGroup: ({ children }: { children?: ReactNode }) => <>{children}</>,
  motion: {
    div: ({ children, className }: { children?: ReactNode; className?: string }) => (
      <div className={className}>{children}</div>
    ),
  },
}));

vi.mock("@/components/ui/BottomSheet", () => ({
  BottomSheet: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
}));

vi.mock("@/lib/motion", () => ({
  useHydratedReducedMotion: () => true,
}));

vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({
    savedStations: ["EMBR", "ROCK"],
    recentStations: [],
    addSavedStation: vi.fn(),
    removeSavedStation: vi.fn(),
    reorderSavedStations: vi.fn(),
    recordRecentStation: vi.fn(),
  }),
}));

import { SavedStationsSheet } from "./SavedStationsSheet";

describe("SavedStationsSheet", () => {
  it("renders the station search picker before the saved stations list", () => {
    const html = renderToStaticMarkup(
      <SavedStationsSheet open onClose={() => {}} onSelectStation={() => {}} allowBrowseUnsaved />,
    );
    const searchIdx = html.indexOf("Search any station");
    const savedIdx = html.indexOf("Embarcadero");
    expect(searchIdx).toBeGreaterThan(-1);
    expect(savedIdx).toBeGreaterThan(-1);
    expect(searchIdx).toBeLessThan(savedIdx);
  });

  it("renders Search stations first in saved-management mode as well", () => {
    const html = renderToStaticMarkup(<SavedStationsSheet open onClose={() => {}} />);
    const searchIdx = html.indexOf("Search stations");
    const savedIdx = html.indexOf("Embarcadero");
    expect(searchIdx).toBeGreaterThan(-1);
    expect(savedIdx).toBeGreaterThan(-1);
    expect(searchIdx).toBeLessThan(savedIdx);
  });
});
