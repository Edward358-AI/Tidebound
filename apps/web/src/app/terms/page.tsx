import { DISCLAIMER_TEXT, UNOFFICIAL_NOTICE } from "@tidebound/bart-ui";
import type { Metadata } from "next";
import Link from "next/link";

import {
  ISSUES_URL,
  LegalPage,
  SOURCE_REPO_URL,
  type LegalSection,
} from "@/components/pages/LegalPage";
import { AppShell } from "@/components/shell/AppShell";
import { buildPageMetadata } from "@/lib/seo";

export const metadata: Metadata = buildPageMetadata({
  title: "Terms",
  description: "Terms of use and transit data disclaimer for Tidebound.",
  path: "/terms",
});

// Checked against the code on 2026-12-08; the maintainer approves it before launch (DESIGN.md
// §11.7).
const SECTIONS: readonly LegalSection[] = [
  {
    heading: "Tidebound is unofficial",
    body: (
      <p>
        {UNOFFICIAL_NOTICE} &quot;BART&quot; is a trademark of the San Francisco Bay Area Rapid
        Transit District, used here only to name the system the app covers.
      </p>
    ),
  },
  {
    heading: "Information can be wrong",
    body: (
      <>
        <p style={{ color: "var(--text-1)" }}>{DISCLAIMER_TEXT}</p>
        <p>
          Arrival times, train positions, fares, and plans are estimates built from BART&apos;s
          data. Train positions are approximate, because BART doesn&apos;t publish them. Tidebound
          is provided as is, without any warranty of accuracy, availability, or fitness for a
          particular purpose.
        </p>
      </>
    ),
  },
  {
    heading: "Active trips, stop alarms, and ride logbook",
    body: (
      <>
        <p>
          Active solo trips and your ride logbook (including both solo trips and locally saved past
          Train Sync rides) are stored strictly on your device in local storage and are never
          tracked, logged, or sent to Tidebound&apos;s servers. Because they live only in your
          browser, clearing site data removes them unless you export a JSON copy in Settings.
        </p>
        <p>
          Boarding reminders and exit stop alarms are a convenience, not a guarantee. Without
          background alerts enabled in Settings, they only run while the Tidebound tab stays open,
          and phones may pause background tabs. Even with background push alerts enabled (which send
          only your push subscription and anonymous trip, stop, alert, or sync details for up to 4
          hours), delivery depends on network signal, your browser or device push service, and
          BART&apos;s live feeds. Always keep track of your train and stop yourself.
        </p>
      </>
    ),
  },
  {
    heading: "Train Sync",
    body: (
      <p>
        Anyone with a sync code can view the room&apos;s riders, stations, and plan—and up to 4
        riders can join unless the host locks the room—so share codes only with people you know. The
        room&apos;s host can change room settings, remove riders, or end the sync. Active Train Sync
        rooms are ephemeral 4-hour server sessions with no server-side ride history. Tidebound only
        suggests trains; you&apos;re responsible for your own safety and plans when meeting someone.
      </p>
    ),
  },
  {
    heading: "Use it fairly",
    body: (
      <p>
        Don&apos;t overload, probe, or disrupt the service, scrape it at high volume, present it as
        official BART software, or use it to break the law or harass anyone. We may limit or block
        access that harms the service for other riders.
      </p>
    ),
  },
  {
    heading: "Availability",
    body: (
      <p>
        Tidebound is a free, independent project. It may change, pause, or shut down at any time.
        Live data stops whenever BART&apos;s feeds or our server are down.
      </p>
    ),
  },
  {
    heading: "Limitation of liability",
    body: (
      <p>
        To the fullest extent the law allows, Tidebound and its maintainer aren&apos;t liable for
        any loss or damage from using the app or being unable to use it, including missed trains,
        missed connections, or fare differences.
      </p>
    ),
  },
  {
    heading: "Privacy",
    body: (
      <p>
        Our <Link href="/privacy">Privacy page</Link> explains what stays on your device, how
        temporary Train Sync and notification data are handled, and our cookie-free aggregate page
        analytics.
      </p>
    ),
  },
  {
    heading: "Open source and data credits",
    body: (
      <>
        <p>
          Tidebound&apos;s <a href={SOURCE_REPO_URL}>source code</a> is released under the GNU
          General Public License v3.0, which covers copying and changing the code. These terms cover
          using the hosted app.
        </p>
        <p>
          Schedules and live data come from BART&apos;s public feeds. Map data is © OpenStreetMap
          contributors, available under the Open Database License. The Manrope and JetBrains Mono
          typefaces are used under the SIL Open Font License.
        </p>
      </>
    ),
  },
  {
    heading: "Changes and questions",
    body: (
      <p>
        We may update these terms. The date at the top shows the current version, and using
        Tidebound after a change means you accept it. For questions, open an issue on{" "}
        <a href={ISSUES_URL}>GitHub</a>.
      </p>
    ),
  },
];

export default function TermsPage() {
  return (
    <AppShell>
      <LegalPage
        title="Terms"
        updated="December 8, 2026"
        intro={
          <p>
            By using Tidebound, you agree to these terms. If you don&apos;t agree, please don&apos;t
            use the app.
          </p>
        }
        sections={SECTIONS}
      />
    </AppShell>
  );
}
