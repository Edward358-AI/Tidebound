import type { Metadata } from "next";

import { ActiveTripView } from "@/components/pages/ActiveTripView";
import { AppShell } from "@/components/shell/AppShell";
import { buildPageMetadata } from "@/lib/seo";

export const metadata: Metadata = buildPageMetadata({
  title: "Active trip",
  description: "Live leg-by-leg BART trip guidance, delay replanning, and exit alarms.",
  path: "/trip",
});

export default function TripPage() {
  return (
    <AppShell>
      <ActiveTripView />
    </AppShell>
  );
}
