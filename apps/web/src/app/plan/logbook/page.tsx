import type { Metadata } from "next";

import { LogbookView } from "@/components/pages/LogbookView";
import { AppShell } from "@/components/shell/AppShell";
import { buildPageMetadata } from "@/lib/seo";

export const metadata: Metadata = buildPageMetadata({
  title: "Ride Logbook",
  description:
    "Your private on-device BART ride history, miles traveled, on-time stats, and station completion.",
  path: "/plan/logbook",
});

export default function LogbookPage() {
  return (
    <AppShell>
      <LogbookView />
    </AppShell>
  );
}
