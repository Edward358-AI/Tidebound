import type { Metadata } from "next";

import { AppShell } from "@/components/shell/AppShell";
import { PersistentMapSlot } from "@/components/shell/PersistentMapSlot";
import { buildPageMetadata } from "@/lib/seo";

export const metadata: Metadata = buildPageMetadata({
  title: "Map",
  description: "Live BART train positions and stop alarms across the network.",
  path: "/map",
});

export default function MapPage() {
  return (
    <AppShell hideFooter>
      <PersistentMapSlot />
    </AppShell>
  );
}
