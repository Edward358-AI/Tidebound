"use client";

import "maplibre-gl/dist/maplibre-gl.css";

import type { Disruption } from "@tidebound/bart-math";
import { OSM_ATTRIBUTION } from "@tidebound/bart-ui";
import { Minus, Plus } from "lucide-react";
import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";

import { IconButton } from "@/components/ui/Button";
import { LineTag } from "@/components/ui/LineTag";
import { MAP_BOUNDS, MAP_STATIONS } from "@/generated/map-geo";
import { getStationName } from "@/lib/bart-static";
import { useLiveData } from "@/lib/live-data";
import { trainHeldText, type CalloutCorner, type DelayRingTier } from "@/lib/map-disruptions";
import {
  buildCorridorEtaGeoJson,
  buildMapStyle,
  buildSelectedCorridorGeoJson,
  buildTrainsGeoJson,
  classifyTrainHitsAtPoint,
  MAP_TILE_BOUNDS,
  parseCalloutImageId,
  parseChipImageId,
  parseDelayRingImageId,
  parseElevatorBadgeId,
  parseTrainIconId,
  resolveMapTap,
  visibleTrains,
  type MapSyncHighlight,
} from "@/lib/map-style";
import { useHydratedReducedMotion } from "@/lib/motion";
import { createFallbackPmtilesHandler, onOfflineMapChange } from "@/lib/offline-map";
import { readSpaSlice, subscribeSpaStateReset, type MapViewportState } from "@/lib/page-state";
import { usePreferences } from "@/lib/preferences";
import { serverNowMs } from "@/lib/server-clock";
import {
  evalTrainDeadReckoning,
  extrapolateTrainAlongTrack,
  MAX_BLEND_DISTANCE_METERS,
  prepareTrainCorrection,
  snapTrainToTrack,
} from "@/lib/track-snap";
import { TRAIN_ARROW_PATH, TRAIN_ARROW_RING } from "@/lib/train-arrow";
import type { TrackedTrain } from "@/lib/types";

import styles from "./MapCanvas.module.css";

export interface MapCanvasProps {
  /** False when parked off `/map` so animations/resize pause without destroying WebGL. */
  active?: boolean;
  trains: readonly TrackedTrain[];
  disruptions?: readonly Disruption[];
  elevatorStationIds?: readonly string[];
  activeLineIds: readonly string[];
  selectedTripId: string | null;
  selectedTrain?: TrackedTrain | null;
  selectedTrainEstimated?: boolean;
  selectedStationId?: string | null;
  followedTripId: string | null;
  syncHighlight?: MapSyncHighlight | null;
  /** Width of the desktop side panel (0 when collapsed) so camera padding adapts cleanly. */
  desktopPanelWidth?: number;
  /** A click on a train gives its trip id; a click anywhere else on the map gives null. */
  onMapClick: (tripId: string | null) => void;
  /** Called when clicking a station circle or label on the map. */
  onStationClick?: (stationId: string) => void;
  /** Called when clicking a disruption chip or marked stretch on the map. */
  onDisruptionClick?: (disruptionId: string) => void;
  /** Optional request to pan/zoom the camera onto a disrupted stretch. */
  focusDisruption?: { id: string; nonce: number } | null;
  /** Optional request to pan/zoom the camera onto a station. */
  focusStation?: { id: string; nonce: number } | null;
  /** Increment to reset the camera zoom back to the full BART network bounds. */
  resetZoomNonce?: number;
  /** Skip restoring persisted viewport when a deep-link station/train drives the camera. */
  skipSavedViewport?: boolean;
  /** Called whenever the map camera settles (used to preserve zoom & pan across routes). */
  onViewportChange?: (viewport: MapViewportState) => void;
}

const stationCoordById = new Map(
  MAP_STATIONS.features.map((f) => [f.properties.id, f.geometry.coordinates] as const),
);

let pmtilesRegistered = false;

/** The mobile sheet's default peek height + buffer, keeping ~85% open map above it. */
export const SHEET_HALF = 0.4;
const MOBILE_PEEK_PADDING_PX = 88;
const DEFAULT_DESKTOP_PANEL_WIDTH_PX = 340;

/** Keeps the camera's focus clear of the desktop panel (if open) and the mobile peek sheet. */
function panelPadding(desktopPanelWidth = DEFAULT_DESKTOP_PANEL_WIDTH_PX, containerWidth?: number) {
  if (!window.matchMedia("(min-width: 768px)").matches) {
    return {
      top: 20,
      right: 20,
      bottom: MOBILE_PEEK_PADDING_PX,
      left: 20,
    };
  }
  const desiredLeft =
    desktopPanelWidth > 0
      ? Math.min(
          desktopPanelWidth + 32,
          containerWidth ? Math.floor(containerWidth * 0.48) : desktopPanelWidth + 32,
        )
      : 40;
  return { top: 40, right: 40, bottom: 40, left: desiredLeft };
}

interface Chooser {
  trains: TrackedTrain[];
  placement: CSSProperties;
}

/** `.chooser`'s width in MapCanvas.module.css. */
const CHOOSER_WIDTH = 248;

/**
 * Puts the list just above the tap, where a finger doesn't cover it, or below it near the top
 * edge. It stays clear of the desktop panel and inside the map.
 */
function chooserPlacement(
  { x, y }: { x: number; y: number },
  count: number,
  container: HTMLElement,
): CSSProperties {
  const pad = panelPadding(DEFAULT_DESKTOP_PANEL_WIDTH_PX, container.clientWidth);
  const left = Math.min(
    Math.max(8, pad.left - 24, x - CHOOSER_WIDTH / 2),
    container.clientWidth - CHOOSER_WIDTH - 8,
  );
  const estimatedHeight = 44 + 52 * count;
  return y - 16 - estimatedHeight >= 8
    ? { left, top: y - 16, transform: "translateY(-100%)" }
    : { left, top: y + 16 };
}

/**
 * Draws one train arrow in a line color with its ring, at the screen's pixel density. A
 * selected train also gets its 13px selection ring around the arrow.
 */
function drawTrainArrow(fill: string, ring: string, selectRing: string | null) {
  const box = selectRing ? 32 : 22;
  const ratio = Math.ceil(window.devicePixelRatio || 1);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = box * ratio;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.scale(ratio, ratio);
  ctx.translate(box / 2, box / 2);
  if (selectRing) {
    ctx.beginPath();
    ctx.arc(0, 0, 13, 0, Math.PI * 2);
    ctx.lineWidth = 2;
    ctx.strokeStyle = selectRing;
    ctx.stroke();
  }
  const arrow = new Path2D(TRAIN_ARROW_PATH);
  // Stroke first at double width, so the fill covers its inner half and only the ring shows.
  ctx.lineJoin = "round";
  ctx.lineWidth = TRAIN_ARROW_RING * 2;
  ctx.strokeStyle = ring;
  ctx.stroke(arrow);
  ctx.fillStyle = fill;
  ctx.fill(arrow);
  return { image: ctx.getImageData(0, 0, canvas.width, canvas.height), pixelRatio: ratio };
}

/** Stretchable rounded pill background for train minutes badges. */
function drawChipPill(fill: string, stroke: string) {
  const w = 24;
  const h = 20;
  const r = 6;
  const ratio = Math.ceil(window.devicePixelRatio || 1);
  const canvas = document.createElement("canvas");
  canvas.width = w * ratio;
  canvas.height = h * ratio;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.scale(ratio, ratio);
  ctx.beginPath();
  ctx.roundRect(0.75, 0.75, w - 1.5, h - 1.5, r);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = stroke;
  ctx.stroke();
  return {
    image: ctx.getImageData(0, 0, canvas.width, canvas.height),
    pixelRatio: ratio,
    stretchX: [[r * ratio, (w - r) * ratio]] as Array<[number, number]>,
    stretchY: [[r * ratio, (h - r) * ratio]] as Array<[number, number]>,
    content: [3 * ratio, 3 * ratio, (w - 3) * ratio, (h - 3) * ratio] as [
      number,
      number,
      number,
      number,
    ],
  };
}

/**
 * Stretchable chatbox callout with three rounded corners and one sharp corner pointing at
 * the track stretch (anchored via MapLibre `text-anchor`).
 */
function drawCalloutChip(fill: string, stroke: string, corner: CalloutCorner) {
  const w = 36;
  const h = 30;
  const ratio = Math.ceil(window.devicePixelRatio || 1);
  const canvas = document.createElement("canvas");
  canvas.width = w * ratio;
  canvas.height = h * ratio;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const flipX = corner === "bottom-right" || corner === "top-right";
  const flipY = corner === "top-left" || corner === "top-right";
  ctx.scale(ratio, ratio);
  ctx.translate(flipX ? w : 0, flipY ? h : 0);
  ctx.scale(flipX ? -1 : 1, flipY ? -1 : 1);

  ctx.beginPath();
  ctx.moveTo(7, 1);
  ctx.lineTo(29, 1);
  ctx.arcTo(35, 1, 35, 7, 6);
  ctx.lineTo(35, 17);
  ctx.arcTo(35, 23, 29, 23, 6);
  ctx.lineTo(11, 23);
  ctx.lineTo(1, 28.5);
  ctx.lineTo(1, 7);
  ctx.arcTo(1, 1, 7, 1, 6);
  ctx.closePath();

  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.lineJoin = "round";
  ctx.strokeStyle = stroke;
  ctx.stroke();

  return {
    image: ctx.getImageData(0, 0, canvas.width, canvas.height),
    pixelRatio: ratio,
    stretchX: (flipX ? [[9 * ratio, 22 * ratio]] : [[14 * ratio, 27 * ratio]]) as Array<
      [number, number]
    >,
    stretchY: (flipY ? [[14 * ratio, 22 * ratio]] : [[8 * ratio, 16 * ratio]]) as Array<
      [number, number]
    >,
    content: (flipY
      ? [8 * ratio, 11 * ratio, 28 * ratio, 25 * ratio]
      : [8 * ratio, 5 * ratio, 28 * ratio, 19 * ratio]) as [number, number, number, number],
  };
}

/** Zoomed-out ring around a late train arrow, scaled in stroke weight by delay tier (1–3). */
function drawDelayRing(color: string, tier: DelayRingTier) {
  const box = 36;
  const ratio = Math.ceil(window.devicePixelRatio || 1);
  const canvas = document.createElement("canvas");
  canvas.width = box * ratio;
  canvas.height = box * ratio;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const cfg =
    tier === 3
      ? { radius: 13, lineWidth: 4.8, alpha: 1.0 }
      : tier === 2
        ? { radius: 12, lineWidth: 3.0, alpha: 0.95 }
        : { radius: 11, lineWidth: 1.6, alpha: 0.9 };

  ctx.scale(ratio, ratio);
  ctx.translate(box / 2, box / 2);
  ctx.beginPath();
  ctx.arc(0, 0, cfg.radius, 0, Math.PI * 2);
  ctx.globalAlpha = cfg.alpha;
  ctx.lineWidth = cfg.lineWidth;
  ctx.strokeStyle = color;
  ctx.stroke();

  return { image: ctx.getImageData(0, 0, canvas.width, canvas.height), pixelRatio: ratio };
}

function resolveMissingMapImage(m: MapLibreMap, id: string) {
  if (m.hasImage(id)) return;
  const colors = parseTrainIconId(id);
  if (colors) {
    const arrow = drawTrainArrow(colors.fill, colors.ring, colors.selectRing);
    if (arrow) m.addImage(id, arrow.image, { pixelRatio: arrow.pixelRatio });
    return;
  }
  const chipColors = parseChipImageId(id);
  if (chipColors) {
    const pill = drawChipPill(chipColors.fill, chipColors.stroke);
    if (pill) {
      m.addImage(id, pill.image, {
        pixelRatio: pill.pixelRatio,
        stretchX: pill.stretchX,
        stretchY: pill.stretchY,
        content: pill.content,
      });
    }
    return;
  }
  const callout = parseCalloutImageId(id);
  if (callout) {
    const box = drawCalloutChip(callout.fill, callout.stroke, callout.corner);
    if (box) {
      m.addImage(id, box.image, {
        pixelRatio: box.pixelRatio,
        stretchX: box.stretchX,
        stretchY: box.stretchY,
        content: box.content,
      });
    }
    return;
  }
  const delayRing = parseDelayRingImageId(id);
  if (delayRing) {
    const ring = drawDelayRing(delayRing.color, delayRing.tier);
    if (ring) m.addImage(id, ring.image, { pixelRatio: ring.pixelRatio });
    return;
  }
  const elevColors = parseElevatorBadgeId(id);
  if (elevColors) {
    const badge = drawElevatorBadge(elevColors.fill, elevColors.stroke);
    if (badge) m.addImage(id, badge.image, { pixelRatio: badge.pixelRatio });
  }
}

/** 18 px circular elevator badge with centered up/down triangles and top-right to bottom-left slash. */
function drawElevatorBadge(fill: string, stroke: string) {
  const box = 20;
  const ratio = Math.max(2, Math.ceil(window.devicePixelRatio || 1));
  const canvas = document.createElement("canvas");
  canvas.width = box * ratio;
  canvas.height = box * ratio;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.scale(ratio, ratio);
  ctx.translate(box / 2, box / 2);

  // Outer 18 px badge circle with 1.15 px ring
  ctx.beginPath();
  ctx.arc(0, 0, 8.5, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 1.15;
  ctx.strokeStyle = stroke;
  ctx.stroke();

  // Centered up + down elevator triangles
  ctx.fillStyle = stroke;
  ctx.beginPath();
  ctx.moveTo(0, -5.8);
  ctx.lineTo(3, -1.5);
  ctx.lineTo(-3, -1.5);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(0, 5.8);
  ctx.lineTo(3, 1.5);
  ctx.lineTo(-3, 1.5);
  ctx.closePath();
  ctx.fill();

  // Top-right to bottom-left "no" diagonal slash with a thin halo cutout so
  // the triangles read cleanly and don't fuse into the diagonal stroke.
  ctx.beginPath();
  ctx.moveTo(5, -5);
  ctx.lineTo(-5, 5);
  ctx.lineWidth = 2.8;
  ctx.lineCap = "butt";
  ctx.strokeStyle = fill;
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(5.5, -5.5);
  ctx.lineTo(-5.5, 5.5);
  ctx.lineWidth = 1.5;
  ctx.lineCap = "round";
  ctx.strokeStyle = stroke;
  ctx.stroke();

  return { image: ctx.getImageData(0, 0, canvas.width, canvas.height), pixelRatio: ratio };
}

/** The basemap's required credit. Phones show it on the sheet (MapView), so it moves with it. */
export function MapAttribution({ className }: { className?: string }) {
  return (
    <a
      href="https://www.openstreetmap.org/copyright"
      target="_blank"
      rel="noreferrer"
      className={`type-micro ${className ?? ""}`}
      style={{ color: "var(--text-3)" }}
    >
      {OSM_ATTRIBUTION}
    </a>
  );
}

const WAKE_SNAP_GAP_MS = 15_000;
const FOLLOW_DEFAULT_ZOOM = 13;
const WAKE_FADE_MS = 350;
const WAKE_FADE_START_OPACITY = 0.25;
const TRAIN_SYMBOL_LAYERS = ["bart-trains", "bart-trains-top"] as const;

function setTrainLayerOpacity(m: MapLibreMap | null, opacity: number): void {
  if (!m) return;
  for (const layerId of TRAIN_SYMBOL_LAYERS) {
    if (m.getLayer(layerId)) {
      m.setPaintProperty(layerId, "icon-opacity", opacity);
    }
  }
}

/**
 * The live map (DESIGN.md §11.5): our self-hosted OpenStreetMap basemap read from one PMTiles
 * file, with BART lines, stations, and trains drawn on top. If the tile file is missing, the
 * basemap stays blank and the lines still draw.
 */
export function MapCanvas({
  active = true,
  trains,
  disruptions = [],
  elevatorStationIds = [],
  activeLineIds,
  selectedTripId,
  selectedTrain = null,
  selectedTrainEstimated = false,
  selectedStationId = null,
  followedTripId,
  syncHighlight = null,
  desktopPanelWidth = DEFAULT_DESKTOP_PANEL_WIDTH_PX,
  onMapClick,
  onStationClick,
  onDisruptionClick,
  focusDisruption = null,
  focusStation = null,
  resetZoomNonce = 0,
  skipSavedViewport = false,
  onViewportChange,
}: MapCanvasProps) {
  const { resolvedTheme } = usePreferences();
  const { offline } = useLiveData();
  const reduced = useHydratedReducedMotion();
  const containerRef = useRef<HTMLDivElement>(null);
  const onClickRef = useRef(onMapClick);
  const onStationClickRef = useRef(onStationClick);
  const onDisruptionClickRef = useRef(onDisruptionClick);
  const skipSavedViewportRef = useRef(skipSavedViewport);
  skipSavedViewportRef.current = skipSavedViewport;
  const onViewportChangeRef = useRef(onViewportChange);
  onViewportChangeRef.current = onViewportChange;
  const desktopPanelWidthRef = useRef(desktopPanelWidth);
  desktopPanelWidthRef.current = desktopPanelWidth;
  const prevCollapsedRef = useRef(desktopPanelWidth === 0);
  const prevOfflineRef = useRef(offline);
  const [map, setMap] = useState<MapLibreMap | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  mapRef.current = map;
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  const [offlineMapRev, setOfflineMapRev] = useState(0);

  useEffect(() => {
    if (prevOfflineRef.current === offline) return;
    prevOfflineRef.current = offline;
    // Re-read PMTiles header maxzoom (15 online vs 14 saved offline) when connectivity changes.
    setOfflineMapRev((r) => r + 1);
  }, [offline]);
  // Several trains under one tap: the rider picks one from a short list at the tap.
  const [chooser, setChooser] = useState<Chooser | null>(null);
  const chooserRef = useRef<Chooser | null>(null);
  const chooserEl = useRef<HTMLDivElement>(null);
  const renderedTrainsRef = useRef<readonly TrackedTrain[]>(trains.map((t) => snapTrainToTrack(t)));
  const baseTrainsRef = useRef<readonly TrackedTrain[]>(trains);
  const lastSnapshotMsRef = useRef<number>(0);
  const wasHiddenRef = useRef<boolean>(typeof document !== "undefined" ? document.hidden : false);
  const trainFadeRafRef = useRef<number>(0);
  const wasActiveRef = useRef(active);
  const overlayRef = useRef({
    resolvedTheme,
    activeLineIds,
    selectedTripId,
    selectedTrain,
    selectedTrainEstimated,
    selectedStationId,
    followedTripId,
    syncHighlight,
    disruptions,
    elevatorStationIds,
  });
  overlayRef.current = {
    resolvedTheme,
    activeLineIds,
    selectedTripId,
    selectedTrain,
    selectedTrainEstimated,
    selectedStationId,
    followedTripId,
    syncHighlight,
    disruptions,
    elevatorStationIds,
  };
  // The trains drawn right now (tweened, filtered), which is what a tap is tested against.
  const shownRef = useRef<readonly TrackedTrain[]>([]);

  useEffect(() => {
    onClickRef.current = onMapClick;
    onStationClickRef.current = onStationClick;
    onDisruptionClickRef.current = onDisruptionClick;
    chooserRef.current = chooser;
  }, [onMapClick, onStationClick, onDisruptionClick, chooser]);

  useEffect(() => {
    chooserEl.current?.querySelector("button")?.focus();
  }, [chooser]);

  // Create the map once, client-side only; the next effect gives it its style.
  useEffect(() => {
    let disposed = false;
    let instance: MapLibreMap | null = null;

    void Promise.all([import("maplibre-gl")]).then(([maplibregl]) => {
      const container = containerRef.current;
      if (disposed || !container) return;
      if (!pmtilesRegistered) {
        // Copied there by scripts/copy-map-worker.mjs on dev and build.
        maplibregl.setWorkerUrl(`${window.location.origin}/map/maplibre-gl-worker.mjs`);
        maplibregl.addProtocol("pmtiles", createFallbackPmtilesHandler());
        pmtilesRegistered = true;
      }

      const savedViewport = !skipSavedViewportRef.current
        ? (readSpaSlice("map")?.viewport ?? null)
        : null;
      const validSavedViewport =
        savedViewport &&
        Array.isArray(savedViewport.center) &&
        savedViewport.center.length === 2 &&
        savedViewport.center.every((n) => typeof n === "number" && Number.isFinite(n)) &&
        typeof savedViewport.zoom === "number" &&
        Number.isFinite(savedViewport.zoom)
          ? savedViewport
          : null;

      const m = new maplibregl.Map({
        container,
        style: { version: 8, sources: {}, layers: [] },
        ...(validSavedViewport
          ? { center: validSavedViewport.center, zoom: validSavedViewport.zoom }
          : {
              bounds: MAP_BOUNDS,
              fitBoundsOptions: {
                padding: panelPadding(desktopPanelWidthRef.current, container.clientWidth),
              },
            }),
        // Never pan or zoom out past the street data, so no empty strip shows.
        maxBounds: MAP_TILE_BOUNDS,
        minZoom: 8,
        maxZoom: 18,
        attributionControl: false,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
      });
      m.touchZoomRotate.disableRotation();
      m.keyboard.disableRotation();

      // The furthest a rider can zoom out is the whole network; the streets around it are margin.
      const fitNetworkMinZoom = () => {
        const fit = m.cameraForBounds(MAP_BOUNDS, {
          padding: panelPadding(desktopPanelWidthRef.current, container.clientWidth),
        });
        if (fit?.zoom !== undefined) m.setMinZoom(fit.zoom);
      };
      fitNetworkMinZoom();
      m.on("resize", fitNetworkMinZoom);

      // Train arrows, pill chips, callouts, delay rings, and elevator badges are drawn on demand.
      m.setMissingStyleImageResolver((id) => resolveMissingMapImage(m, id));

      const trainHitsAt = (point: { x: number; y: number }) =>
        classifyTrainHitsAtPoint(
          shownRef.current,
          (t) => m.project([t.lng, t.lat]),
          m.getZoom(),
          point,
        );

      const queryFeatureProp = (
        layerId: string,
        radiusPx: number,
        prop: string,
        lineFilter?: readonly string[],
      ): string | null => {
        if (!m.getLayer(layerId)) return null;
        const features = m.queryRenderedFeatures(
          [
            [pointBox(radiusPx).minX, pointBox(radiusPx).minY],
            [pointBox(radiusPx).maxX, pointBox(radiusPx).maxY],
          ],
          { layers: [layerId] },
        );
        for (const f of features) {
          if (lineFilter && lineFilter.length > 0) {
            const lid = f.properties?.id;
            if (typeof lid !== "string" || !lineFilter.includes(lid)) continue;
          }
          const raw = f.properties?.[prop];
          if (typeof raw === "string" && raw.length > 0) return raw;
        }
        return null;
      };

      let activePoint = { x: 0, y: 0 };
      const pointBox = (radiusPx: number) => ({
        minX: activePoint.x - radiusPx,
        minY: activePoint.y - radiusPx,
        maxX: activePoint.x + radiusPx,
        maxY: activePoint.y + radiusPx,
      });

      const featureHitsAt = (point: { x: number; y: number }) => {
        activePoint = point;
        const activeLines = overlayRef.current.activeLineIds;
        const labelStationId = queryFeatureProp("bart-station-labels", 4, "id");
        const circleStationId =
          queryFeatureProp("bart-stations", 10, "id") ??
          queryFeatureProp("bart-elevator-badges", 8, "id");
        const chipDisruptionId = queryFeatureProp("bart-disruption-chips", 4, "disruptionId");
        const stretchDisruptionId =
          queryFeatureProp("bart-disruption-glow", 6, "disruptionId", activeLines) ??
          queryFeatureProp("bart-disruption-ghost", 6, "closedBy", activeLines);
        return { labelStationId, circleStationId, chipDisruptionId, stretchDisruptionId };
      };

      const hasAnyHoverHit = (point: { x: number; y: number }): boolean => {
        if (trainHitsAt(point).reach.length > 0) return true;
        activePoint = point;
        const activeLines = overlayRef.current.activeLineIds;
        return (
          queryFeatureProp("bart-station-labels", 4, "id") !== null ||
          queryFeatureProp("bart-stations", 10, "id") !== null ||
          queryFeatureProp("bart-elevator-badges", 8, "id") !== null ||
          queryFeatureProp("bart-disruption-chips", 4, "disruptionId") !== null ||
          queryFeatureProp("bart-disruption-glow", 6, "disruptionId", activeLines) !== null ||
          queryFeatureProp("bart-disruption-ghost", 6, "closedBy", activeLines) !== null
        );
      };

      // MapLibre only fires click when the pointer barely moved, so a drag never counts.
      m.on("click", (e) => {
        const { direct, reach } = trainHitsAt(e.point);
        const { labelStationId, circleStationId, chipDisruptionId, stretchDisruptionId } =
          featureHitsAt(e.point);
        const tap = resolveMapTap({
          directTrainHits: direct,
          reachTrainHits: reach,
          labelStationId,
          circleStationId,
          chipDisruptionId,
          stretchDisruptionId,
        });
        const wasChoosing = chooserRef.current !== null;

        if (tap.kind === "trains") {
          const hits = tap.trains;
          const next =
            hits.length > 1
              ? { trains: hits, placement: chooserPlacement(e.point, hits.length, container) }
              : null;
          chooserRef.current = next;
          setChooser(next);
          if (next) return;
          onClickRef.current(hits[0]!.tripId);
          return;
        }

        chooserRef.current = null;
        setChooser(null);

        if (tap.kind === "station") {
          onStationClickRef.current?.(tap.stationId);
          return;
        }

        if (tap.kind === "disruption") {
          onDisruptionClickRef.current?.(tap.disruptionId);
          return;
        }

        // A click on empty map while the chooser list was open only closes the list.
        if (wasChoosing) return;
        onClickRef.current(null);
      });
      m.on("mousemove", (e) => {
        m.getCanvas().style.cursor = hasAnyHoverHit(e.point) ? "pointer" : "";
      });
      // The list points at where the trains were; once the map moves, it's stale.
      m.on("movestart", () => {
        chooserRef.current = null;
        setChooser(null);
      });
      m.on("moveend", () => {
        const c = m.getCenter();
        onViewportChangeRef.current?.({ center: [c.lng, c.lat], zoom: m.getZoom() });
      });

      prevCollapsedRef.current = desktopPanelWidthRef.current === 0;
      instance = m;
      setMap(m);
    });

    const unsubSpaReset = subscribeSpaStateReset(() => {
      if (!instance) return;
      instance.fitBounds(MAP_BOUNDS, {
        padding: panelPadding(desktopPanelWidthRef.current, containerRef.current?.clientWidth),
        duration: 0,
      });
    });

    const unsubOfflineMap = onOfflineMapChange(() => {
      setOfflineMapRev((r) => r + 1);
    });

    return () => {
      disposed = true;
      unsubSpaReset();
      unsubOfflineMap();
      instance?.remove();
    };
  }, []);

  const activeLinesKey = activeLineIds.join(",");
  const disruptionsKey = JSON.stringify(disruptions);
  const elevatorKey = elevatorStationIds.join(",");
  const syncKey = JSON.stringify(syncHighlight ?? null);
  const selectedCorridorEndId =
    selectedTrain?.upcomingStops.filter((s) => !s.skipped).at(-1)?.stationId ??
    selectedTrain?.nextStationId ??
    "";
  const selectedCorridorKey = selectedTrain
    ? `${selectedTrain.tripId}:${selectedTrain.lineId}:${selectedCorridorEndId}`
    : "";

  // MapLibre diffs the new style against the old one; train coordinates stream via GeoJSON setData.
  useEffect(() => {
    const lines = overlayRef.current.activeLineIds;
    // A new line filter changes what's drawn before the next train update arrives.
    shownRef.current = visibleTrains(
      renderedTrainsRef.current,
      lines,
      overlayRef.current.syncHighlight?.trains.map((t) => t.tripId),
    );
    if (!map) return;
    // Re-register so Fast Refresh updates to canvas image generators take effect without reload.
    map.setMissingStyleImageResolver((id) => resolveMissingMapImage(map, id));
    map.setStyle(
      buildMapStyle(resolvedTheme, window.location.origin, {
        trains: renderedTrainsRef.current,
        activeLineIds: lines,
        selectedTripId,
        selectedTrain: overlayRef.current.selectedTrain,
        estimated: overlayRef.current.selectedTrainEstimated,
        selectedStationId,
        followedTripId,
        syncHighlight: overlayRef.current.syncHighlight,
        disruptions: overlayRef.current.disruptions,
        elevatorStationIds: overlayRef.current.elevatorStationIds,
        tileCacheRev: offlineMapRev,
      }),
    );
  }, [
    map,
    resolvedTheme,
    activeLinesKey,
    selectedTripId,
    selectedCorridorKey,
    selectedStationId,
    followedTripId,
    syncKey,
    disruptionsKey,
    elevatorKey,
    offlineMapRev,
  ]);

  useEffect(() => {
    if (!map) return;
    const etaSource = map.getSource("bart-corridor-etas") as GeoJSONSource | undefined;
    if (!etaSource) return;
    const lines = overlayRef.current.activeLineIds;
    const show = Boolean(
      selectedTrain && (lines.length === 0 || lines.includes(selectedTrain.lineId)),
    );
    etaSource.setData(
      show
        ? buildCorridorEtaGeoJson(selectedTrain, { estimated: selectedTrainEstimated })
        : { type: "FeatureCollection", features: [] },
    );
  }, [map, selectedTrain, selectedTrainEstimated, activeLinesKey, resolvedTheme]);

  const applyPositions = useCallback((list: readonly TrackedTrain[]) => {
    renderedTrainsRef.current = list;
    const overlay = overlayRef.current;
    shownRef.current = visibleTrains(
      list,
      overlay.activeLineIds,
      overlay.syncHighlight?.trains.map((t) => t.tripId),
    );
    const source = mapRef.current?.getSource("bart-trains") as GeoJSONSource | undefined;
    source?.setData(
      buildTrainsGeoJson(overlay.resolvedTheme, {
        trains: list,
        activeLineIds: overlay.activeLineIds,
        selectedTripId: overlay.selectedTripId,
        followedTripId: overlay.followedTripId,
        syncHighlight: overlay.syncHighlight,
      }),
    );
    const corridorSource = mapRef.current?.getSource("bart-selected-corridor") as
      | GeoJSONSource
      | undefined;
    if (corridorSource && overlay.selectedTrain) {
      const liveSelected = list.find((tr) => tr.tripId === overlay.selectedTrain?.tripId);
      corridorSource.setData(
        buildSelectedCorridorGeoJson(
          liveSelected
            ? { ...overlay.selectedTrain, lat: liveSelected.lat, lng: liveSelected.lng }
            : overlay.selectedTrain,
          overlay.disruptions,
        ),
      );
    }
  }, []);

  const stopWakeFade = useCallback((restoreOpacity: boolean) => {
    if (trainFadeRafRef.current) {
      window.cancelAnimationFrame(trainFadeRafRef.current);
      trainFadeRafRef.current = 0;
    }
    if (restoreOpacity) {
      setTrainLayerOpacity(mapRef.current, 1);
    }
  }, []);

  const runWakeFade = useCallback(
    (m: MapLibreMap) => {
      stopWakeFade(false);
      if (reducedRef.current) {
        setTrainLayerOpacity(m, 1);
        return;
      }
      setTrainLayerOpacity(m, WAKE_FADE_START_OPACITY);
      const fadeStart = performance.now();
      const fadeStep = (now: number) => {
        if (reducedRef.current || document.hidden || mapRef.current !== m) {
          trainFadeRafRef.current = 0;
          setTrainLayerOpacity(m, 1);
          return;
        }
        const t = Math.min(1, Math.max(0, (now - fadeStart) / WAKE_FADE_MS));
        const opacity = WAKE_FADE_START_OPACITY + (1 - WAKE_FADE_START_OPACITY) * t;
        setTrainLayerOpacity(m, opacity);
        if (t < 1) {
          trainFadeRafRef.current = window.requestAnimationFrame(fadeStep);
        } else {
          trainFadeRafRef.current = 0;
        }
      };
      trainFadeRafRef.current = window.requestAnimationFrame(fadeStep);
    },
    [stopWakeFade],
  );

  // Track background sleep state and advance cached trains locally on Frame 1 of tab wake (Bug 3).
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden) {
        wasHiddenRef.current = true;
        return;
      }
      const nowServerMs = serverNowMs();
      const sourceList =
        baseTrainsRef.current.length > 0 ? baseTrainsRef.current : renderedTrainsRef.current;
      if (sourceList.length > 0) {
        applyPositions(
          sourceList.map((t) => extrapolateTrainAlongTrack(snapTrainToTrack(t), nowServerMs)),
        );
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stopWakeFade(true);
    };
  }, [applyPositions, stopWakeFade]);

  useEffect(() => {
    if (reduced) stopWakeFade(true);
  }, [reduced, stopWakeFade]);

  useLayoutEffect(() => {
    if (!active) {
      wasActiveRef.current = false;
      wasHiddenRef.current = true;
      stopWakeFade(true);
      chooserRef.current = null;
      setChooser(null);
      return;
    }
    const returning = !wasActiveRef.current;
    wasActiveRef.current = true;
    if (!map || !returning) return;
    const sourceList =
      baseTrainsRef.current.length > 0 ? baseTrainsRef.current : renderedTrainsRef.current;
    if (sourceList.length > 0) {
      const nowServerMs = serverNowMs();
      applyPositions(
        sourceList.map((t) => extrapolateTrainAlongTrack(snapTrainToTrack(t), nowServerMs)),
      );
    }
    const raf = window.requestAnimationFrame(() => {
      map.resize();
      map.triggerRepaint();
    });
    return () => {
      window.cancelAnimationFrame(raf);
    };
  }, [map, active, applyPositions, stopWakeFade]);

  // Forward dead-reckon train markers along track curves with a 1.5 s poll-correction blend,
  // or snap + 350 ms micro-fade on tab wake / > 15 s snapshot gap.
  useEffect(() => {
    baseTrainsRef.current = trains;
    const snappedTrains = trains.map((t) => snapTrainToTrack(t));
    const nowWallMs = Date.now();
    const nowServerMs = serverNowMs(nowWallMs);
    const prevSnapshotMs = lastSnapshotMsRef.current;
    const isStaleGap = prevSnapshotMs > 0 && nowWallMs - prevSnapshotMs > WAKE_SNAP_GAP_MS;
    const isWakeSnap = active && !document.hidden && (wasHiddenRef.current || isStaleGap);

    if (trains.length > 0 && active && !document.hidden) {
      lastSnapshotMsRef.current = nowWallMs;
      wasHiddenRef.current = false;
    }

    if (!active || !map || reduced || document.hidden) {
      applyPositions(snappedTrains.map((t) => extrapolateTrainAlongTrack(t, nowServerMs)));
      return;
    }

    const startMap = new Map(renderedTrainsRef.current.map((t) => [t.tripId, t]));
    const forceSnap = renderedTrainsRef.current.length === 0 || isWakeSnap;
    const prepared = snappedTrains.map((next) =>
      prepareTrainCorrection(
        startMap.get(next.tripId),
        next,
        nowServerMs,
        MAX_BLEND_DISTANCE_METERS,
        { forceSnap },
      ),
    );

    const frame0 = prepared.map((entry) => evalTrainDeadReckoning(entry, nowServerMs, 0));
    applyPositions(frame0.map((r) => r.train));

    if (isWakeSnap && snappedTrains.length > 0) {
      runWakeFade(map);
    }

    if (!frame0.some((r) => r.active)) {
      return;
    }

    const startTime = performance.now();
    let rafId = 0;

    const step = (now: number) => {
      if (document.hidden) {
        return;
      }
      const elapsedMs = now - startTime;
      const frameServerMs = serverNowMs();
      const results = prepared.map((entry) =>
        evalTrainDeadReckoning(entry, frameServerMs, elapsedMs),
      );
      applyPositions(results.map((r) => r.train));
      if (results.some((r) => r.active)) {
        rafId = window.requestAnimationFrame(step);
      }
    };

    rafId = window.requestAnimationFrame(step);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [map, trains, reduced, active, applyPositions, runWakeFade]);

  // Recompute minimum zoom on panel resize/collapse and re-center overview when toggling collapsed.
  useEffect(() => {
    if (!map || !active) return;
    const isCollapsed = desktopPanelWidth === 0;
    const collapsedToggled = prevCollapsedRef.current !== isCollapsed;
    prevCollapsedRef.current = isCollapsed;

    const padding = panelPadding(desktopPanelWidth, containerRef.current?.clientWidth);
    const fit = map.cameraForBounds(MAP_BOUNDS, { padding });
    if (fit?.zoom !== undefined) {
      map.setMinZoom(fit.zoom);
    }

    if (
      collapsedToggled &&
      !followedTripId &&
      window.matchMedia("(min-width: 768px)").matches &&
      map.getZoom() <= map.getMinZoom() + 0.6
    ) {
      map.fitBounds(MAP_BOUNDS, {
        padding,
        duration: reduced ? 0 : 220,
      });
    }
  }, [map, desktopPanelWidth, followedTripId, reduced, active]);

  // Focus the camera on a disrupted stretch when picked from the HUD.
  useEffect(() => {
    if (!map || !active || !focusDisruption) return;
    const disruption = overlayRef.current.disruptions.find((d) => d.id === focusDisruption.id);
    if (!disruption) return;
    const coords = disruption.stationIds
      .map((id) => stationCoordById.get(id))
      .filter((pt): pt is [number, number] => pt !== undefined);
    if (coords.length === 0) return;

    const padding = panelPadding(desktopPanelWidthRef.current, containerRef.current?.clientWidth);
    const duration = reduced ? 0 : 450;

    let minLng = Infinity;
    let maxLng = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (const [lng, lat] of coords) {
      if (lng < minLng) minLng = lng;
      if (lng > maxLng) maxLng = lng;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }

    if (coords.length === 1 || (minLng === maxLng && minLat === maxLat)) {
      map.easeTo({
        center: coords[0]!,
        zoom: Math.max(map.getZoom(), 12),
        padding,
        duration,
      });
      return;
    }

    map.fitBounds(
      [
        [minLng, minLat],
        [maxLng, maxLat],
      ],
      { padding, maxZoom: 12.5, duration },
    );
  }, [map, focusDisruption, reduced, active]);

  // Focus the camera on a station when requested (e.g. from Train Sync rider map link).
  useEffect(() => {
    if (!map || !active || !focusStation) return;
    const coord = stationCoordById.get(focusStation.id);
    if (!coord) return;
    map.easeTo({
      center: coord,
      zoom: Math.max(map.getZoom(), 12.5),
      padding: panelPadding(desktopPanelWidthRef.current, containerRef.current?.clientWidth),
      duration: reduced ? 0 : 450,
    });
  }, [map, focusStation, reduced, active]);

  // Follow the train. MapLibre skips the animation when the rider prefers reduced motion.
  useEffect(() => {
    if (!map || !active || !followedTripId) return;
    const train = trains.find((t) => t.tripId === followedTripId);
    if (!train) return;
    map.easeTo({
      center: [train.lng, train.lat],
      zoom: Math.max(map.getZoom(), FOLLOW_DEFAULT_ZOOM),
      padding: panelPadding(desktopPanelWidthRef.current, containerRef.current?.clientWidth),
    });
  }, [map, followedTripId, trains, active]);

  // Step back to default follow zoom only if the user zoomed further in than FOLLOW_DEFAULT_ZOOM.
  useEffect(() => {
    if (!map || !active || !resetZoomNonce) return;
    if (map.getZoom() <= FOLLOW_DEFAULT_ZOOM) return;
    map.easeTo({
      zoom: FOLLOW_DEFAULT_ZOOM,
      padding: panelPadding(desktopPanelWidthRef.current, containerRef.current?.clientWidth),
      duration: reduced ? 0 : 450,
    });
  }, [map, resetZoomNonce, reduced, active]);

  const closeChooser = () => {
    chooserRef.current = null;
    setChooser(null);
  };

  const choose = (tripId: string) => {
    closeChooser();
    // Picking the train that's already selected keeps it (a plain click on it lets go).
    if (tripId !== selectedTripId) onMapClick(tripId);
  };

  return (
    <div className={styles.canvasWrap}>
      <div
        ref={containerRef}
        className={styles.map}
        role="region"
        aria-label="Bay Area BART train map"
      />

      {chooser && (
        <div
          ref={chooserEl}
          className={styles.chooser}
          style={chooser.placement}
          role="group"
          aria-label={`${chooser.trains.length} trains here`}
          onKeyDown={(e) => {
            if (e.key === "Escape") closeChooser();
          }}
        >
          <p className={`type-small ${styles.chooserTitle}`}>{chooser.trains.length} trains here</p>
          {chooser.trains.map((train) => {
            const heldLabel = trainHeldText(train);
            return (
              <button
                key={train.tripId}
                type="button"
                className={styles.chooserRow}
                onClick={() => choose(train.tripId)}
              >
                <LineTag lineId={train.lineId} variant="bar" />
                <span className={styles.chooserText}>
                  <span className="type-small-strong">Toward {train.headsign}</span>
                  <span className={styles.chooserSubRow}>
                    <span className="type-small" style={{ color: "var(--text-2)" }}>
                      Next {getStationName(train.nextStationId)}
                    </span>
                    {heldLabel && <span className={styles.chooserHeldBadge}>{heldLabel}</span>}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      <div className={styles.controls}>
        <div className={styles.zoomGroup}>
          <IconButton aria-label="Zoom in" className={styles.zoomBtn} onClick={() => map?.zoomIn()}>
            <Plus size={16} strokeWidth={1.5} />
          </IconButton>
          <IconButton
            aria-label="Zoom out"
            className={styles.zoomBtn}
            onClick={() => map?.zoomOut()}
          >
            <Minus size={16} strokeWidth={1.5} />
          </IconButton>
        </div>
        <MapAttribution className={styles.attribution} />
      </div>
    </div>
  );
}
