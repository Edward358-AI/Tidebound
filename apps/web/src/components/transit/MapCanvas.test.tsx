// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MapCanvas } from "@/components/transit/MapCanvas";
import { resetServerClockForTest } from "@/lib/server-clock";
import { getStitchedTracks, projectOntoTrack } from "@/lib/track-snap";
import type { TrackedTrain } from "@/lib/types";

const setDataCalls: Array<{ coordinates: [number, number]; tripId: string }[]> = [];
const paintCalls: Array<{ layerId: string; prop: string; value: unknown }> = [];
const fitBoundsCalls: unknown[][] = [];
const easeToCalls: Array<Record<string, unknown>> = [];
let mockZoom = 11;
let reducedMotionMatches = false;

vi.mock("maplibre-gl", () => {
  class MockMap {
    private layers = new Set<string>(["bart-trains", "bart-trains-top"]);
    touchZoomRotate = { disableRotation: vi.fn() };
    keyboard = { disableRotation: vi.fn() };
    on = vi.fn();
    off = vi.fn();
    remove = vi.fn();
    zoomIn = vi.fn();
    zoomOut = vi.fn();
    getZoom = () => mockZoom;
    getMinZoom = () => 9;
    setMinZoom = vi.fn();
    getCenter = () => ({ lng: -122.27, lat: 37.8 });
    cameraForBounds = () => ({ zoom: 9.5 });
    fitBounds = (...args: unknown[]) => {
      fitBoundsCalls.push(args);
    };
    easeTo = (opts: Record<string, unknown>) => {
      easeToCalls.push(opts);
    };
    project = ([lng, lat]: [number, number]) => ({ x: lng * 100, y: lat * 100 });
    getCanvas = () => ({ style: { cursor: "" } });
    setMissingStyleImageResolver = vi.fn();
    setStyle = vi.fn();
    hasImage = () => true;
    addImage = vi.fn();
    getLayer = (id: string) => (this.layers.has(id) ? { id } : undefined);
    getSource = (id: string) =>
      id === "bart-trains"
        ? {
            setData: (geojson: {
              features: Array<{
                geometry: { coordinates: [number, number] };
                properties: { tripId: string };
              }>;
            }) => {
              setDataCalls.push(
                geojson.features.map((f) => ({
                  tripId: f.properties.tripId,
                  coordinates: f.geometry.coordinates,
                })),
              );
            },
          }
        : undefined;
    setPaintProperty = (layerId: string, prop: string, value: unknown) => {
      paintCalls.push({ layerId, prop, value });
    };
    queryRenderedFeatures = () => [];
  }

  return {
    default: {
      Map: MockMap,
      setWorkerUrl: vi.fn(),
      addProtocol: vi.fn(),
    },
    Map: MockMap,
    setWorkerUrl: vi.fn(),
    addProtocol: vi.fn(),
  };
});

vi.mock("@/lib/live-data", () => ({
  useLiveData: () => ({ offline: false }),
}));

vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({ resolvedTheme: "dark" }),
}));

vi.mock("@/lib/offline-map", () => ({
  createFallbackPmtilesHandler: () => vi.fn(),
  onOfflineMapChange: () => () => {},
}));

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
}

function makeYellowTrain(lat: number, lng: number, overrides?: Partial<TrackedTrain>): TrackedTrain {
  return {
    tripId: "Y-1",
    routeId: "1",
    lineId: "yellow",
    headsign: "Antioch",
    directionId: 0,
    lat,
    lng,
    bearingDeg: 18,
    status: "IN_TRANSIT",
    previousStationId: "12TH",
    nextStationId: "19TH",
    nextPlatformStopId: "19TH_1",
    nextPlatformCode: "1",
    progress: 0.4,
    speedMps: 20,
    computedAtMs: Date.now(),
    delaySec: 0,
    etaNextSec: 60,
    realtime: true,
    approximate: true,
    upcomingStops: [],
    ...overrides,
  };
}

describe("MapCanvas Layer 1B dead-reckoning & Bug 3 wake snap+fade", () => {
  const baseNowMs = 1_700_000_000_000;
  let rafQueue: Array<FrameRequestCallback> = [];
  let nextRafId = 1;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(baseNowMs);
    resetServerClockForTest();
    setDocumentHidden(false);
    reducedMotionMatches = false;
    mockZoom = 11;
    setDataCalls.length = 0;
    paintCalls.length = 0;
    fitBoundsCalls.length = 0;
    easeToCalls.length = 0;
    rafQueue = [];
    nextRafId = 1;

    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return nextRafId++;
      }),
    );
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("prefers-reduced-motion") ? reducedMotionMatches : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const flushMicrotasks = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const stepRaf = async (advanceMs: number) => {
    await act(async () => {
      vi.advanceTimersByTime(advanceMs);
      const pending = rafQueue.splice(0, rafQueue.length);
      for (const cb of pending) {
        cb(performance.now());
      }
    });
  };

  it("advances locally on Frame 1 when waking from hidden, then snaps + fades 0.25->1.0 over 350ms when fresh trains arrive", async () => {
    // 12TH -> 19TH yellow track point
    const t0 = makeYellowTrain(37.8045, -122.271, { computedAtMs: baseNowMs, speedMps: 25 });
    const { rerender } = render(
      <MapCanvas
        trains={[t0]}
        activeLineIds={[]}
        selectedTripId={null}
        followedTripId={null}
        onMapClick={vi.fn()}
      />,
    );
    await flushMicrotasks();

    const initialCallCount = setDataCalls.length;
    expect(initialCallCount).toBeGreaterThan(0);

    // Hide the tab and advance time by 20s (simulate backgrounded tab)
    setDocumentHidden(true);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    vi.advanceTimersByTime(20_000);

    // Wake the tab BEFORE fresh network trains arrive: Frame 1 must immediately advance cached position forward
    const callsBeforeWake = setDataCalls.length;
    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(setDataCalls.length).toBeGreaterThan(callsBeforeWake);
    const wakeCoords = setDataCalls[setDataCalls.length - 1]![0]!.coordinates;
    const yellowTrack = getStitchedTracks().get("yellow")!;
    const p0 = projectOntoTrack(yellowTrack, t0.lat, t0.lng)!;
    const pWake = projectOntoTrack(yellowTrack, wakeCoords[1], wakeCoords[0])!;
    expect(pWake.alongM - p0.alongM).toBeGreaterThan(100);

    // Now fresh snapshot arrives after wake: snaps directly to fresh coords & runs 350ms 0.25 -> 1.0 fade
    const freshNow = Date.now();
    const freshTrain = makeYellowTrain(37.8075, -122.269, {
      computedAtMs: freshNow,
      speedMps: 20,
    });
    paintCalls.length = 0;

    rerender(
      <MapCanvas
        trains={[freshTrain]}
        activeLineIds={[]}
        selectedTripId={null}
        followedTripId={null}
        onMapClick={vi.fn()}
      />,
    );
    await flushMicrotasks();

    const snapCoords = setDataCalls[setDataCalls.length - 1]![0]!.coordinates;
    const pFresh = projectOntoTrack(yellowTrack, freshTrain.lat, freshTrain.lng)!;
    const pSnap = projectOntoTrack(yellowTrack, snapCoords[1], snapCoords[0])!;
    expect(Math.abs(pSnap.alongM - pFresh.alongM)).toBeLessThan(2);

    // Opacity starts at 0.25 on both bart-trains and bart-trains-top
    expect(paintCalls).toContainEqual({
      layerId: "bart-trains",
      prop: "icon-opacity",
      value: 0.25,
    });
    expect(paintCalls).toContainEqual({
      layerId: "bart-trains-top",
      prop: "icon-opacity",
      value: 0.25,
    });

    // Advance 360ms across rAF steps: opacity finishes at 1 AND dead-reckoning advances forward
    const pBeforeRaf = projectOntoTrack(yellowTrack, snapCoords[1], snapCoords[0])!;
    await stepRaf(200);
    await stepRaf(200);
    const finalOpacities = paintCalls.filter((c) => c.layerId === "bart-trains");
    expect(finalOpacities[finalOpacities.length - 1]?.value).toBe(1);
    const afterWakeCoords = setDataCalls[setDataCalls.length - 1]![0]!.coordinates;
    const pAfterWakeRaf = projectOntoTrack(yellowTrack, afterWakeCoords[1], afterWakeCoords[0])!;
    expect(pAfterWakeRaf.alongM - pBeforeRaf.alongM).toBeGreaterThan(5);
  });

  it("keeps forward dead-reckoning rAF running on initial mount even when computedAtMs >= serverNowMs()", async () => {
    const t0 = makeYellowTrain(37.8045, -122.271, {
      computedAtMs: baseNowMs + 50, // slight clock skew / offline computedAtMs >= now
      speedMps: 25,
    });
    render(
      <MapCanvas
        trains={[t0]}
        activeLineIds={[]}
        selectedTripId={null}
        followedTripId={null}
        onMapClick={vi.fn()}
      />,
    );
    await flushMicrotasks();

    const yellowTrack = getStitchedTracks().get("yellow")!;
    const initialCoords = setDataCalls[setDataCalls.length - 1]![0]!.coordinates;
    const pInitial = projectOntoTrack(yellowTrack, initialCoords[1], initialCoords[0])!;

    // Advance 2s across rAF: train must advance forward (~48.75m at 25 m/s) instead of freezing
    await stepRaf(2_000);
    const movedCoords = setDataCalls[setDataCalls.length - 1]![0]!.coordinates;
    const pMoved = projectOntoTrack(yellowTrack, movedCoords[1], movedCoords[0])!;
    expect(pMoved.alongM - pInitial.alongM).toBeGreaterThan(40);
  });

  it("snaps on >15s snapshot gap and skips fade when prefers-reduced-motion is enabled", async () => {
    reducedMotionMatches = true;
    const t0 = makeYellowTrain(37.8045, -122.271, { computedAtMs: baseNowMs, speedMps: 20 });
    const { rerender } = render(
      <MapCanvas
        trains={[t0]}
        activeLineIds={[]}
        selectedTripId={null}
        followedTripId={null}
        onMapClick={vi.fn()}
      />,
    );
    await flushMicrotasks();

    // Advance 16s without visibilitychange (> 15_000 ms gap)
    vi.advanceTimersByTime(16_000);
    const t1 = makeYellowTrain(37.8065, -122.2698, { computedAtMs: Date.now(), speedMps: 20 });
    paintCalls.length = 0;

    rerender(
      <MapCanvas
        trains={[t1]}
        activeLineIds={[]}
        selectedTripId={null}
        followedTripId={null}
        onMapClick={vi.fn()}
      />,
    );
    await flushMicrotasks();

    // Snapped directly to t1, and NO 0.25 fade under reduced motion
    const snapCoords = setDataCalls[setDataCalls.length - 1]![0]!.coordinates;
    const yellowTrack = getStitchedTracks().get("yellow")!;
    const pT1 = projectOntoTrack(yellowTrack, t1.lat, t1.lng)!;
    const pSnap = projectOntoTrack(yellowTrack, snapCoords[1], snapCoords[0])!;
    expect(Math.abs(pSnap.alongM - pT1.alongM)).toBeLessThan(2);
    expect(paintCalls.some((c) => c.value === 0.25)).toBe(false);
  });

  it("blends small residuals smoothly over 1.5s while advancing forward on normal 10s updates", async () => {
    const t0 = makeYellowTrain(37.804, -122.2713, { computedAtMs: baseNowMs, speedMps: 20 });
    const { rerender } = render(
      <MapCanvas
        trains={[t0]}
        activeLineIds={[]}
        selectedTripId={null}
        followedTripId={null}
        onMapClick={vi.fn()}
      />,
    );
    await flushMicrotasks();

    // Normal 5s tick (<= 15_000ms) with a 150m correction
    vi.advanceTimersByTime(5_000);
    const t1 = makeYellowTrain(37.8058, -122.2702, { computedAtMs: Date.now(), speedMps: 20 });
    paintCalls.length = 0;

    rerender(
      <MapCanvas
        trains={[t1]}
        activeLineIds={[]}
        selectedTripId={null}
        followedTripId={null}
        onMapClick={vi.fn()}
      />,
    );
    await flushMicrotasks();

    // Should NOT trigger wake fade
    expect(paintCalls.some((c) => c.value === 0.25)).toBe(false);

    const yellowTrack = getStitchedTracks().get("yellow")!;
    const pTargetAtPoll = projectOntoTrack(yellowTrack, t1.lat, t1.lng)!;
    const pPrev = projectOntoTrack(yellowTrack, t0.lat, t0.lng)!;

    // Step 16ms: still blending away from prev (has not jumped straight to target yet)
    await stepRaf(16);
    const c16 = setDataCalls[setDataCalls.length - 1]![0]!.coordinates;
    const p16 = projectOntoTrack(yellowTrack, c16[1], c16[0])!;
    expect(p16.alongM).toBeGreaterThan(pPrev.alongM);
    expect(p16.alongM).toBeLessThan(pTargetAtPoll.alongM);

    // Step past adaptive 6000ms blend: residual finishes decaying smoothly without rocketing
    await stepRaf(6_100);
    const cDone = setDataCalls[setDataCalls.length - 1]![0]!.coordinates;
    const pDone = projectOntoTrack(yellowTrack, cDone[1], cDone[0])!;
    expect(pDone.alongM - pTargetAtPoll.alongM).toBeCloseTo(20 * 6.116, -1);
  });

  it("eases back to zoom 13 without resetting to network bounds when stopping follow", async () => {
    mockZoom = 15;
    const t0 = makeYellowTrain(37.804, -122.2713, { computedAtMs: baseNowMs, speedMps: 20 });
    const { rerender } = render(
      <MapCanvas
        trains={[t0]}
        activeLineIds={[]}
        selectedTripId="Y-1"
        followedTripId="Y-1"
        resetZoomNonce={0}
        onMapClick={vi.fn()}
      />,
    );
    await flushMicrotasks();
    fitBoundsCalls.length = 0;
    easeToCalls.length = 0;

    // Stopping follow while zoomed in (> 13) eases smoothly back to 13 without fitBounds
    rerender(
      <MapCanvas
        trains={[t0]}
        activeLineIds={[]}
        selectedTripId="Y-1"
        followedTripId={null}
        resetZoomNonce={1}
        onMapClick={vi.fn()}
      />,
    );
    await flushMicrotasks();
    expect(fitBoundsCalls.length).toBe(0);
    expect(easeToCalls.some((c) => c.zoom === 13)).toBe(true);

    // Stopping follow when already zoomed at or below 13 leaves zoom untouched
    mockZoom = 11;
    fitBoundsCalls.length = 0;
    easeToCalls.length = 0;
    rerender(
      <MapCanvas
        trains={[t0]}
        activeLineIds={[]}
        selectedTripId="Y-1"
        followedTripId={null}
        resetZoomNonce={2}
        onMapClick={vi.fn()}
      />,
    );
    await flushMicrotasks();
    expect(fitBoundsCalls.length).toBe(0);
    expect(easeToCalls.length).toBe(0);
  });
});
