import type { Metadata } from "next";

import { ISSUES_URL, LegalPage, type LegalSection } from "@/components/pages/LegalPage";
import { AppShell } from "@/components/shell/AppShell";
import { buildPageMetadata } from "@/lib/seo";

export const metadata: Metadata = buildPageMetadata({
  title: "Privacy",
  description:
    "Tidebound has no accounts, ads, or tracking cookies. Your settings stay on your device, and page-view counts are cookie-free.",
  path: "/privacy",
});

// Checked against the code on 2026-12-08; the maintainer approves it before launch (DESIGN.md
// §11.7). A new storage key, server field, request, or third-party call means an edit here.
const SECTIONS: readonly LegalSection[] = [
  {
    heading: "What stays on your device",
    body: (
      <>
        <p>
          Tidebound keeps these on your device (in browser storage and caches), not on our server:
        </p>
        <ul>
          <li>
            Your theme (dark, light, or system), fare type, default stop alarm lead time, and
            whether the Home feature guide is shown
          </li>
          <li>
            Your saved stations, recently searched stations, and last selected station on Home or
            Departures
          </li>
          <li>That you accepted the disclaimer, and which service advisories you dismissed</li>
          <li>
            Your notification preferences (background alerts on or off, per-category toggles, and
            per-alarm or per-sync mute choices)
          </li>
          <li>
            Stop alarms you set: the train, your stop, how early to alert you, and whether each
            alarm is muted
          </li>
          <li>
            Your active solo trip and personal ride logbook (covering both solo trips and locally
            saved past Train Sync rides, plus a small list of removed Sync receipt IDs so dismissed
            rides aren&apos;t re-added; saved Sync receipts omit rider names and keep only ride
            counts alongside the room&apos;s receipt ID). Active solo trips and your ride logbook
            stay strictly on your device in local storage and are never tracked, logged, or sent to
            Tidebound&apos;s servers
          </li>
          <li>
            For any active Train Sync: your rider ID, an ephemeral rider token for host or check-in
            actions (pruned automatically within 6 hours if not cleared earlier), any check-ins
            queued while offline, and a temporary cached copy of the room for the current visit
          </li>
          <li>
            Minor current-visit UI memory, such as whether the home map animation played and which
            page to return to from Settings or Alerts
          </li>
        </ul>
        <p>
          You can clear your saved local data at any time in Settings (using Reset local data, Clear
          logbook, Clear cache, and Remove for the offline street map) or by clearing your
          browser&apos;s site data for Tidebound (which also clears temporary session memory). If
          you export a settings backup code or ride logbook JSON file in Settings, it is generated
          locally on your device—it never touches our server, and backup codes exclude active sync
          tokens and live alarms (logbook JSON contains only your ride receipts without rider
          names).
        </p>
        <p>
          Tidebound also caches its pages, code, BART&apos;s schedule, the last live delays and
          alerts, and the server clock offset locally on your device so estimates keep working with
          no signal. If you download the offline street map in Settings, the map tiles (and any
          in-progress download state so it can resume) stay in your browser&apos;s offline
          file/cache storage until you tap Remove in Settings or your browser evicts cached data.
          Nothing about you leaves your device.
        </p>
      </>
    ),
  },
  {
    heading: "What reaches our server",
    body: (
      <>
        <p>
          To show departures, trips, alerts, and trains, your browser asks our server for them. A
          trip request names the two stations, the time, and your fare type, so the fares come back
          right. While you follow a train or have a stop alarm set, your browser tells the server
          which train to send updates for. It never sends your stop unless you enable background
          stop-alarm notifications. The server answers these requests without storing a history of
          them; to prevent abuse, it briefly holds IP request timestamps in memory only (never
          written to disk) to rate-limit Train Sync (HTTP and live socket) and push-notification
          endpoints, and briefly holds push-endpoint timestamps in memory (up to 5 minutes) to
          rate-limit test alerts.
        </p>
        <p>
          If you enable background alerts in Settings, your browser creates a random Web Push
          endpoint through your browser maker&apos;s push service (Apple, Google, Mozilla, or
          Microsoft). While a stop alarm (including optional 10-minute pre-boarding alerts and
          1/2/5-minute exit stop alarms for active solo trips) or Train Sync alert is active, our
          server keeps that push endpoint, its encryption keys, your active notification category
          choices, and only the anonymous transit alert details needed to send it (trip ID, line,
          headsign, stop, platform, service date, alert kind, and lead time—or sync code, optional
          rider ID, and alert categories) temporarily (up to 4 hours) so it can wake your device or
          installed home-screen app when your train or stop approaches or your sync changes—even
          across routine server restarts. Registrations are automatically deleted as soon as the
          alarm fires, you cancel or end the trip, you disable background alerts, or within 4 hours.
        </p>
        <p>
          When you start or join a Train Sync, the server holds that sync temporarily so live
          updates and routine server restarts don&apos;t drop your ride. It keeps the sync&apos;s
          six-character code, up to 4 riders&apos; starting stations and entered names (or numbered
          labels like &quot;Rider 1&quot;), and a random ephemeral token per rider so only you can
          send your check-ins or host actions. It also keeps the destination, the meeting station,
          readiness timing, routing preference, and buffer time if chosen, lock status, the planned
          trip, and ephemeral check-in details (such as boarded or arrived status, optional train
          car position, and pending destination suggestions). Every sync is deleted automatically
          within 4 hours (and sooner when idle or finished), with no accounts or long-term history.
        </p>
        <p>
          Anyone who has a sync&apos;s code can see its riders, stations, and plan. Share a code
          only with the people you&apos;re riding with.
        </p>
      </>
    ),
  },
  {
    heading: "Analytics and no tracking cookies",
    body: (
      <>
        <p>
          Tidebound has no accounts, ads, tracking cookies, or cross-site tracking pixels. We never
          sell or share anything the app handles.
        </p>
        <p>
          Tidebound uses Vercel Web Analytics to count aggregate page views and basic technical
          details (page path, referrer, browser, operating system, device type, and country or
          region) without setting cookies or storing personal identifiers. Train Sync share codes
          are stripped from analytics URLs before events leave your browser, so active sync rooms
          aren&apos;t exposed.
        </p>
        <p>
          The app&apos;s fonts and map are served from Tidebound&apos;s own hosting, so opening
          Tidebound doesn&apos;t contact Google or a map company. BART&apos;s schedules are built
          into the app, and our server fetches its live data. Your browser only contacts BART if you
          follow a link to bart.gov.
        </p>
      </>
    ),
  },
  {
    heading: "Location and notifications",
    body: (
      <>
        <p>Tidebound never asks for your location. Stop alarms follow your train, not you.</p>
        <p>
          Tidebound only asks your browser for notification permission when you turn on Background
          alerts in Settings. Your browser keeps that choice, and you can turn off or mute
          individual alerts anytime in Settings or Alerts. With background alerts enabled (including
          when added to your Home Screen on iOS), Tidebound&apos;s service worker can receive push
          alerts from our server even while your screen is locked; otherwise, alarms run in your
          browser tab only.
        </p>
      </>
    ),
  },
  {
    heading: "Link previews",
    body: (
      <p>
        When you paste a sync link into a chat app, that app fetches a preview from us and may cache
        it. The preview shows only the sync code, never names, stations, or destinations.
      </p>
    ),
  },
  {
    heading: "Hosting logs",
    body: (
      <p>
        Like any website, the companies that host Tidebound&apos;s website, map, and server may
        record standard technical details, such as IP addresses, browser types, and the pages
        requested, to run and secure their services. We don&apos;t use these details to identify
        anyone or combine them with anything else.
      </p>
    ),
  },
  {
    heading: "Children",
    body: (
      <p>
        Tidebound isn&apos;t directed at children under 13. It doesn&apos;t collect personal
        information from anyone, including children.
      </p>
    ),
  },
  {
    heading: "Changes and questions",
    body: (
      <p>
        If this policy changes, we&apos;ll update this page and the date at the top. For questions,
        open an issue on <a href={ISSUES_URL}>GitHub</a>.
      </p>
    ),
  },
];

export default function PrivacyPage() {
  return (
    <AppShell>
      <LegalPage
        title="Privacy"
        updated="December 8, 2026"
        intro={
          <p>
            Tidebound has no accounts, no ads, and no tracking cookies. Your settings, active solo
            trips, and ride logbook stay strictly on your device—never tracked or sent to our
            server—and page-view counts are aggregate and cookie-free. The only thing our server
            holds about you is an ephemeral Train Sync room you start or join (or a temporary push
            registration if you enable background alerts), and it&apos;s deleted within 4 hours.
            This page explains the details.
          </p>
        }
        sections={SECTIONS}
      />
    </AppShell>
  );
}
