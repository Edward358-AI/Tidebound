import { STORAGE_KEYS } from "@tidebound/bart-ui";
import type { SyncItinerary } from "@tidebound/bart-math";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({ showToast: vi.fn() }),
  useClockNowMs: () => 0,
  useElapsedTickSec: () => 0,
}));

import { computeMergeDiagramLayout, MergeDiagram } from "@/components/transit/MergeDiagram";
import {
  advanceRiderAdminConfirm,
  formatLiveCountdownImminent,
  RiderList,
  SyncCountdown,
  SyncStatusBanner,
} from "@/components/transit/SyncComponents";
import { RoomSettingsModal } from "@/components/transit/SyncRoomModals";
import type { UseSyncRoomResult } from "@/lib/use-sync-room";
import {
  clearStoredSyncSession,
  readStoredSyncSession,
  writeStoredSyncSession,
} from "@/lib/offline-store";
import { flushSyncProgressQueue, readSyncProgressQueue } from "@/lib/sync-progress-queue";
import {
  readStoredRiderId,
  readStoredRiderToken,
  writeStoredRiderCredentials,
} from "@/lib/sync-storage";
import type { SyncSession } from "@/lib/types";

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => Array.from(map.keys())[i] ?? null,
    removeItem: (k) => {
      map.delete(k);
    },
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

function makeSampleItinerary(departureSec: number, scheduledDepartureSec: number): SyncItinerary {
  return {
    kind: "same-train",
    serviceDate: "20261204",
    meetStationId: "EMBR",
    sharedTripId: "T1",
    sharedLineId: "yellow",
    meetTimeSec: departureSec + 900,
    destination: "EMBR",
    arrivalSpreadSec: 0,
    totalWaitSec: 0,
    withinPadding: true,
    scoreSec: 900,
    request: {
      serviceDate: "20261204",
      timeSec: departureSec - 300,
      destination: "EMBR",
      padding: { minMinutes: 5, maxMinutes: 8 },
      maxTransfersPerRider: 2,
      searchWindowSec: 7200,
      fareCategory: "clipper",
      allowRelaxedPadding: false,
      includeBus: false,
      riders: [
        { id: "r1", origin: "ROCK", earliestDepartureSec: departureSec - 300 },
        { id: "r2", origin: "19TH", earliestDepartureSec: departureSec - 300 },
      ],
    },
    riders: [
      {
        riderId: "r1",
        origin: "ROCK",
        approachLegs: [],
        approachTransfers: [],
        sharedLeg: null,
        departureSec,
        arrivalAtMeetSec: departureSec + 900,
        finalArrivalSec: departureSec + 900,
        meetWaitSec: 0,
        instructions: [],
        legs: [
          {
            tripId: "T1",
            routeId: "R1",
            lineId: "yellow",
            directionId: 1,
            headsign: "SFO",
            originStationId: "ROCK",
            originPlatformCode: "2",
            originPlatformStopId: "ROCK_2",
            originStopIndex: 5,
            destinationStationId: "EMBR",
            destinationPlatformCode: "2",
            destinationPlatformStopId: "EMBR_2",
            destinationStopIndex: 10,
            departureSec,
            scheduledDepartureSec,
            departureDelaySec: departureSec - scheduledDepartureSec,
            arrivalSec: departureSec + 900,
            scheduledArrivalSec: departureSec + 900,
            arrivalDelaySec: 0,
            stopCount: 5,
            realtime: true,
          },
        ],
        transfers: [],
      },
      {
        riderId: "r2",
        origin: "19TH",
        approachLegs: [],
        approachTransfers: [],
        sharedLeg: null,
        departureSec: departureSec + 180,
        arrivalAtMeetSec: departureSec + 900,
        finalArrivalSec: departureSec + 900,
        meetWaitSec: 0,
        instructions: [],
        legs: [],
        transfers: [],
      },
    ],
  };
}

function makeSession(
  status: SyncSession["status"],
  progress: "BOARDED" | "MISSED_STOP",
  itinerary: SyncItinerary,
): SyncSession {
  return {
    code: "ABC123",
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    expiresAtMs: 10_000_000,
    revision: 1,
    hostRiderId: "r1",
    isLocked: false,
    destination: "EMBR",
    padding: { minMinutes: 5, maxMinutes: 8 },
    status,
    riders: [
      {
        id: "r1",
        label: "Alice",
        origin: "ROCK",
        joinedAtMs: 1_000,
        activeLegIndex: 0,
        progress,
        boardedTripId: "T1",
      },
      {
        id: "r2",
        label: "Bob",
        origin: "19TH",
        joinedAtMs: 1_100,
        activeLegIndex: 0,
        progress: "WAITING",
        boardedTripId: null,
      },
    ],
    itinerary,
    lastSnapshotVersion: 1,
    lastBreakReasons: [],
    lastChangeSummary: "Bob's train shifted 2 min",
  };
}

describe("SYNC_AUDIT regressions (web)", () => {
  // SYNC_AUDIT #7a
  it("#7a SyncStatusBanner does not show 'In sync' / 'Board at' when a rider missed their stop", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    const html = renderToStaticMarkup(
      <SyncStatusBanner
        session={makeSession("SYNC_OK", "MISSED_STOP", itin)}
        myRiderId="r1"
        boardInMinutes={1}
      />,
    );
    expect(html).not.toContain("In sync");
    expect(html).not.toContain("Board at ");
  });

  // SYNC_AUDIT #7b
  it("#7b SyncStatusBanner on ADJUSTED does not print identical 'instead of' times or tell a BOARDED rider to board", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    const html = renderToStaticMarkup(
      <SyncStatusBanner
        session={makeSession("ADJUSTED", "BOARDED", itin)}
        myRiderId="r1"
        boardInMinutes={1}
      />,
    );
    expect(html).not.toContain("instead of");
    expect(html).not.toContain("Board at ");
  });

  // SYNC_AUDIT #11
  it("#11 flushSyncProgressQueue does not delete a newer check-in enqueued while a flush is in flight", async () => {
    const storage = makeMemoryStorage();
    const { enqueueSyncProgress } = await import("@/lib/sync-progress-queue");
    enqueueSyncProgress(
      { code: "ABC123", riderId: "r1", action: "BOARDED", tripId: "T1", queuedAtMs: 1_000 },
      storage,
    );

    await flushSyncProgressQueue(
      "ABC123",
      async () => {
        enqueueSyncProgress(
          { code: "ABC123", riderId: "r1", action: "MISSED", tripId: "T1", queuedAtMs: 2_000 },
          storage,
        );
        return "sent";
      },
      { nowMs: 2_100, storage },
    );

    const remaining = readSyncProgressQueue(2_200, storage);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.action).toBe("MISSED");
  });

  // SYNC_AUDIT #16b
  it("#16b clearStoredSyncSession removes cached session from sessionStorage", () => {
    const sessStore = makeMemoryStorage();
    vi.stubGlobal("window", { sessionStorage: sessStore });
    try {
      const itin = makeSampleItinerary(30_600, 30_600);
      const sess = makeSession("SYNC_OK", "BOARDED", itin);
      writeStoredSyncSession(sess);
      expect(readStoredSyncSession("ABC123")?.code).toBe("ABC123");
      clearStoredSyncSession("ABC123");
      expect(readStoredSyncSession("ABC123")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // SYNC_AUDIT #18
  it("#18 prunes expired syncRiders/syncTokens credentials past TTL", () => {
    const localStore = makeMemoryStorage();
    vi.stubGlobal("window", { localStorage: localStore });
    try {
      writeStoredRiderCredentials("ABC123", "rider-1", "tok-1", 5_000, 1_000);
      expect(readStoredRiderId("ABC123", 4_000)).toBe("rider-1");
      expect(readStoredRiderToken("ABC123", 4_000)).toBe("tok-1");
      expect(readStoredRiderId("ABC123", 6_000)).toBeNull();
      expect(readStoredRiderToken("ABC123", 6_000)).toBeNull();
      expect(JSON.parse(localStore.getItem(STORAGE_KEYS.syncRiders) ?? "{}")).toEqual({});
      expect(JSON.parse(localStore.getItem(STORAGE_KEYS.syncTokens) ?? "{}")).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // SYNC_AUDIT Appendix #7
  it("Appendix #7 stationary rider in ARRIVAL_PROMPT renders 'At station · meeting soon' in RiderList", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    const sess: SyncSession = {
      ...makeSession("SYNC_OK", "BOARDED", itin),
      riders: [
        {
          id: "r2",
          label: "Bob",
          origin: "EMBR",
          joinedAtMs: 1_000,
          activeLegIndex: 0,
          progress: "ARRIVAL_PROMPT",
          boardedTripId: null,
        },
      ],
    };
    const html = renderToStaticMarkup(<RiderList session={sess} myRiderId="r2" />);
    expect(html).toContain("At station");
    expect(html).not.toContain("On board");
  });

  it("SyncStatusBanner renders compactly on healthy SYNC_OK without repeating 'Board at '", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    const sess: SyncSession = {
      ...makeSession("SYNC_OK", "BOARDED", itin),
      riders: [
        {
          id: "r1",
          label: "Alice",
          origin: "ROCK",
          joinedAtMs: 1_000,
          activeLegIndex: 0,
          progress: "WAITING",
          boardedTripId: null,
        },
        {
          id: "r2",
          label: "Bob",
          origin: "19TH",
          joinedAtMs: 1_100,
          activeLegIndex: 0,
          progress: "WAITING",
          boardedTripId: null,
        },
      ],
    };
    const html = renderToStaticMarkup(
      <SyncStatusBanner session={sess} myRiderId="r1" boardInMinutes={8} />,
    );
    expect(html).toContain("In sync");
    expect(html).toContain("ABC 123");
    expect(html).not.toContain("Board at ");
  });

  it("SyncCountdown renders prominent station, platform badge, line tag, and next summary", () => {
    const html = renderToStaticMarkup(
      <SyncCountdown
        label="Board in"
        minutes={8}
        lineId="red"
        headsign="Millbrae"
        stationName="Downtown Berkeley"
        platformCode="2"
        clockTime="6:47 pm"
        nextSummary="Transfer at MacArthur · Walnut Creek 7:13 pm"
      />,
    );
    expect(html).toContain("Downtown Berkeley");
    expect(html).toContain("Platform 2");
    expect(html).toContain("Red");
    expect(html).toContain("Millbrae");
    expect(html).toContain("Transfer at MacArthur");
  });

  it("RiderList renders JetBrains Mono status text for unboarded WAITING riders", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    const sess: SyncSession = {
      ...makeSession("SYNC_OK", "BOARDED", itin),
      riders: [
        {
          id: "r1",
          label: "Edward",
          origin: "ROCK",
          joinedAtMs: 1_000,
          activeLegIndex: 0,
          progress: "BOARDED",
          boardedTripId: "t1",
        },
        {
          id: "r2",
          label: "Leon",
          origin: "EMBR",
          joinedAtMs: 1_100,
          activeLegIndex: 0,
          progress: "WAITING",
          boardedTripId: null,
        },
      ],
    };
    const html = renderToStaticMarkup(<RiderList session={sess} myRiderId="r1" />);
    expect(html).toContain("At Embarcadero · awaiting train");
    expect(html).toMatch(/tnum[^>]*>At Embarcadero · awaiting train/);
  });

  it("Bug 6: RiderList renders Checked in instead of On train/On board when train has not departed origin yet", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    const sess: SyncSession = {
      ...makeSession("SYNC_OK", "BOARDED", itin),
      riders: [
        {
          id: "r1",
          label: "Edward",
          origin: "ROCK",
          joinedAtMs: 1_000,
          activeLegIndex: 0,
          progress: "BOARDED",
          boardedTripId: "T1",
          departedLegTripId: null,
          liveTrainStatus: {
            tripId: "T1",
            lineId: "yellow",
            headsign: "SFO",
            status: "IN_TRANSIT",
            nextStationId: "ROCK",
            etaNextSec: 120,
            delaySec: 0,
            stopIndex: 4,
          },
        },
        {
          id: "r2",
          label: "Leon",
          origin: "19TH",
          joinedAtMs: 1_100,
          activeLegIndex: 0,
          progress: "BOARDED",
          boardedTripId: "T1",
          departedLegTripId: null,
          liveTrainStatus: null,
        },
      ],
    };
    const html = renderToStaticMarkup(<RiderList session={sess} myRiderId="r1" />);
    expect(html).toContain("Checked in · Approaching Rockridge");
    expect(html).toContain("Checked in · waiting for train");
    expect(html).not.toContain("On train ·");
    expect(html).not.toContain("On board");
  });

  it("S-1: RiderList hides upstream nextStationId when pre-departure stopIndex precedes activeLeg.originStopIndex", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    const sess: SyncSession = {
      ...makeSession("SYNC_OK", "BOARDED", itin),
      riders: [
        {
          id: "r1",
          label: "Edward",
          origin: "ROCK",
          joinedAtMs: 1_000,
          activeLegIndex: 0,
          progress: "BOARDED",
          boardedTripId: "T1",
          departedLegTripId: null,
          liveTrainStatus: {
            tripId: "T1",
            lineId: "yellow",
            headsign: "SFO",
            status: "IN_TRANSIT",
            nextStationId: "CIVC",
            etaNextSec: 120,
            delaySec: 0,
            stopIndex: 2,
          },
        },
        {
          id: "r2",
          label: "Leon",
          origin: "19TH",
          joinedAtMs: 1_100,
          activeLegIndex: 0,
          progress: "WAITING",
          boardedTripId: null,
        },
      ],
    };
    const html = renderToStaticMarkup(<RiderList session={sess} myRiderId="r1" />);
    expect(html).toContain("Checked in · train on the way");
    expect(html).not.toContain("Civic Center");
    expect(html).not.toContain("On train");
  });

  it("S-1: MergeDiagram keeps Step 1 unstruck when pre-departure boarded rider has departedLegTripId === null", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    itin.riders[0]!.instructions = [
      "Board Yellow (SFO) at ROCK Platform 2 at 8:30 am",
      "Exit at EMBR at 8:45 am",
    ];
    const html = renderToStaticMarkup(
      <MergeDiagram
        itinerary={itin}
        riderNames={["Edward", "Leon"]}
        localRiderId="r1"
        localProgress="BOARDED"
        localActiveLegIndex={0}
        localDepartedLegTripId={null}
      />,
    );
    expect(html).toContain("Board Yellow (SFO)");
    expect(html).not.toContain("✓ Board Yellow");
  });

  it("S-4: SyncStatusBanner phrases live delay on same train without 'instead of <scheduled>'", () => {
    const itin = makeSampleItinerary(30_720, 30_600);
    const sess = makeSession("ADJUSTED", "BOARDED", itin);
    sess.riders[0]!.progress = "WAITING";
    sess.riders[0]!.boardedTripId = null;
    sess.planChanged = false;
    const html = renderToStaticMarkup(
      <SyncStatusBanner session={sess} myRiderId="r1" boardInMinutes={8} />,
    );
    expect(html).toContain("Running 2 min late");
    expect(html).not.toContain("instead of");
  });

  it("S-7: RoomSettingsModal renders pending destination request controls for host while open", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    const sess: SyncSession = {
      ...makeSession("SYNC_OK", "BOARDED", itin),
      pendingRequests: [
        {
          id: "req-1",
          riderId: "r2",
          riderLabel: "Sam",
          destination: "DBRK",
          createdAtMs: 5_000,
          compatible: true,
          impactSummary: "Same meet train",
        },
      ],
    };
    const fakeRoom = {
      roomSettingsOpen: true,
      setRoomSettingsOpen: vi.fn(),
      hostBusy: false,
      suggestBusy: false,
      leaveBusy: false,
      hostControlsOpen: false,
      setHostControlsOpen: vi.fn(),
      hostDestInput: "EMBR",
      setHostDestInput: vi.fn(),
      handleHostSettings: vi.fn(),
      nexusControlsOpen: false,
      setNexusControlsOpen: vi.fn(),
      hostNexusInput: null,
      setHostNexusInput: vi.fn(),
      suggestOpen: false,
      setSuggestOpen: vi.fn(),
      suggestDest: null,
      setSuggestDest: vi.fn(),
      handleSubmitSuggestion: vi.fn(),
      handleResolveRequest: vi.fn(),
      handleCancelRequest: vi.fn(),
      openBufferModal: vi.fn(),
      confirmEndOpen: false,
      setConfirmEndOpen: vi.fn(),
      handleEndSyncForAll: vi.fn(),
    } as unknown as UseSyncRoomResult;
    const html = renderToStaticMarkup(
      <RoomSettingsModal
        room={fakeRoom}
        session={sess}
        destinationLabel="Embarcadero"
        showHostActions={true}
        showGuestSuggest={false}
      />,
    );
    expect(html).toContain("Sam suggested Downtown Berkeley");
    expect(html).toContain("Approve");
    expect(html).toContain("Decline");
  });

  it("S-8 (E-4): advanceRiderAdminConfirm requires two steps before transferring host", () => {
    expect(advanceRiderAdminConfirm(null, "host", "r2")).toEqual({
      next: { kind: "host", riderId: "r2" },
      confirmed: false,
    });
    expect(advanceRiderAdminConfirm({ kind: "host", riderId: "r2" }, "host", "r2")).toEqual({
      next: null,
      confirmed: true,
    });
  });

  it("N-2c: SyncStatusBanner guides a BOARDED rider onward when status is NO_SERVICE_REMAINING", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    const sess = makeSession("NO_SERVICE_REMAINING", "BOARDED", itin);
    const html = renderToStaticMarkup(<SyncStatusBanner session={sess} myRiderId="r1" />);
    expect(html).toContain("Stay on board to Embarcadero");
    expect(html).not.toContain("Try another station");
  });

  it("N-6a: formatLiveCountdownImminent renders 'Arriving now' when countdownKind is arrival", () => {
    expect(formatLiveCountdownImminent(15, "arrival")).toBe("Arriving now");
    expect(formatLiveCountdownImminent(-45, "arrival")).toBe("Arriving now");
    expect(formatLiveCountdownImminent(15, "departure")).toBe("Departing now");
    expect(formatLiveCountdownImminent(-45, "departure")).toBe("Train departed");
  });

  it("N-6c: SyncStatusBanner uses 'Approaching <dest>' rather than 'Plan updated' on timing-only ARRIVAL_PROMPT", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    const sess = makeSession("ADJUSTED", "BOARDED", itin);
    sess.riders[0]!.progress = "ARRIVAL_PROMPT";
    sess.planChanged = false;
    const html = renderToStaticMarkup(<SyncStatusBanner session={sess} myRiderId="r1" />);
    expect(html).toContain("Approaching Embarcadero");
    expect(html).not.toContain("Plan updated");
  });

  it("keeps In sync banner for a boarded rider on timing-only ADJUSTED updates", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    const sess = makeSession("ADJUSTED", "BOARDED", itin);
    sess.planChanged = false;
    const html = renderToStaticMarkup(<SyncStatusBanner session={sess} myRiderId="r1" />);
    expect(html).toContain("In sync");
    expect(html).not.toContain("Plan updated");
  });

  it("computeMergeDiagramLayout leaves generous clearance between tracks and right-side text", () => {
    for (const count of [2, 3, 4, 5]) {
      for (const mobile of [true, false]) {
        const layout = computeMergeDiagramLayout(count, mobile);
        expect(layout.labelsX - layout.xLast).toBeGreaterThanOrEqual(46);
      }
    }
  });

  it("T-54: SyncStatusBanner renders Sync paused and a 1-tap Resume sync button", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    const sess = makeSession("PAUSED", "BOARDED", itin);
    sess.riders[0]!.progress = "WAITING";
    const html = renderToStaticMarkup(
      <SyncStatusBanner session={sess} myRiderId="r1" onFindNewPlan={() => {}} />,
    );
    expect(html).toContain("Sync paused");
    expect(html).toContain("Resume sync");
  });

  it("T-35: MergeDiagram surfaces Last train tonight, transfer risk/margin, and Next backup sync", () => {
    const itin = makeSampleItinerary(30_600, 30_600);
    itin.nextBackupMeetTimeSec = 31_500;
    itin.riders[0]!.legs[0]!.isLastTrain = true;
    itin.riders[0]!.transfers = [
      {
        stationId: "MCAR",
        fromPlatformStopId: "K30-2",
        fromPlatformCode: "2",
        toPlatformStopId: "K30-4",
        toPlatformCode: "4",
        fromRouteId: "4",
        toRouteId: "1",
        minTransferSec: 0,
        waitSec: 60,
        marginSec: 60,
        transferMarginSec: 60,
        isCrossPlatform: true,
        isTimedTransfer: true,
        incomingDelaySec: 240,
        risk: "at-risk",
      },
    ];
    const html = renderToStaticMarkup(
      <MergeDiagram
        itinerary={itin}
        riderNames={["You", "Alex"]}
        localRiderId="r1"
        localProgress="WAITING"
        localActiveLegIndex={0}
      />,
    );
    expect(html).toContain("Last train tonight");
    expect(html).toContain("At risk — incoming train +4m late");
    expect(html).toContain("Next backup sync:");
  });
});
