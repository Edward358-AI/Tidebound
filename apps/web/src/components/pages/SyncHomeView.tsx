"use client";

import type { StationId } from "@tidebound/bart-data";
import { DEFAULT_SYNC_PADDING, type SyncPadding, type SyncPriority } from "@tidebound/bart-math";
import { ERROR_COPY } from "@tidebound/bart-ui";
import { ChevronDown, ChevronUp, Minus, Plus } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { SyncAvailabilityNotice, SyncRoomPreviewCard } from "@/components/transit/SyncComponents";
import { Button, ButtonLink } from "@/components/ui/Button";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { SignalGlyph } from "@/components/ui/SignalGlyph";
import { StationPicker } from "@/components/ui/StationPicker";
import { TextInput } from "@/components/ui/TextInput";
import { useActiveTrip } from "@/lib/active-trip";
import {
  ApiError,
  createSyncSession,
  getSyncSession,
  joinSyncSession,
  removeSyncRider,
} from "@/lib/api";
import { stationById } from "@/lib/bart-static";
import { formatEpochClockTime, formatShareCode, normalizeShareCodeInput } from "@/lib/format";
import { clearStoredSyncSession, writeStoredSyncSession } from "@/lib/offline-store";
import {
  readPersistentSlice,
  readSpaSlice,
  resolveSyncHomeMobileTab,
  subscribeSpaStateReset,
  writePersistentSlice,
  writeSpaSlice,
} from "@/lib/page-state";
import { useActiveSync, usePreferences } from "@/lib/preferences";
import { unregisterSyncPush } from "@/lib/push";
import { SAMPLE_DATA_ONLY, SYNC_PREVIEW_LINKS } from "@/lib/sample-mode";
import {
  clampSyncPadding,
  SYNC_PADDING_MAX_CAP,
  SYNC_PADDING_MAX_LIMIT,
  SYNC_PADDING_MIN_CAP,
  SYNC_PADDING_MIN_LIMIT,
} from "@/lib/sync-padding";
import {
  clearStoredRiderCredentials,
  readStoredRiderId,
  readStoredRiderToken,
  writeStoredRiderCredentials,
} from "@/lib/sync-storage";
import type { SyncSession } from "@/lib/types";
import { useSyncAvailabilityCheck } from "@/lib/use-sync-check";

import styles from "./SyncHomeView.module.css";

export function SyncHomeView() {
  const router = useRouter();
  const { hydrated, setActiveSync, clearActiveSync, showToast } = usePreferences();
  const activeSync = useActiveSync();
  const { hasActiveSoloTrip } = useActiveTrip();
  const activeSyncRef = useRef(activeSync);
  activeSyncRef.current = activeSync;
  const [mobileTab, setMobileTab] = useState<"start" | "join">("start");
  const userPickedTabRef = useRef(false);

  // Start a sync form
  const [startOrigin, setStartOrigin] = useState<StationId | null>(null);
  const [startName, setStartName] = useState("");
  const [startDest, setStartDest] = useState<StationId | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [nexusHint, setNexusHint] = useState<StationId | null>(null);
  const [priority, setPriority] = useState<SyncPriority>("meet-asap");
  const [padding, setPadding] = useState<SyncPadding>(() => ({ ...DEFAULT_SYNC_PADDING }));
  const [draftPadding, setDraftPadding] = useState<{ min: string | null; max: string | null }>({
    min: null,
    max: null,
  });
  const [startError, setStartError] = useState<string | null>(null);
  const [startBusy, setStartBusy] = useState(false);

  // Join with a code form
  const [rawCode, setRawCode] = useState("");
  const [joinOrigin, setJoinOrigin] = useState<StationId | null>(null);
  const [joinName, setJoinName] = useState("");
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinBusy, setJoinBusy] = useState(false);
  const [previewStatus, setPreviewStatus] = useState<"idle" | "loading" | "not-found" | "loaded">(
    "idle",
  );
  const [previewSession, setPreviewSession] = useState<SyncSession | null>(null);
  const [stateRestored, setStateRestored] = useState(false);

  useEffect(() => {
    if (!hydrated || stateRestored) return;
    const spa = readSpaSlice("syncHome");
    const activeTabSaved = readPersistentSlice("syncActiveTab");
    if (!userPickedTabRef.current) {
      setMobileTab(
        resolveSyncHomeMobileTab({
          hasActiveSync: Boolean(activeSync),
          savedMobileTab: activeTabSaved?.mobileTab ?? null,
          spaMobileTab: spa?.mobileTab ?? null,
        }),
      );
    }
    if (spa) {
      if (spa.startOrigin && stationById.has(spa.startOrigin)) {
        setStartOrigin(spa.startOrigin);
      }
      if (typeof spa.startName === "string") setStartName(spa.startName);
      if (spa.startDest && stationById.has(spa.startDest)) {
        setStartDest(spa.startDest);
      }
      if (typeof spa.moreOpen === "boolean") setMoreOpen(spa.moreOpen);
      if (spa.nexusHint && stationById.has(spa.nexusHint)) {
        setNexusHint(spa.nexusHint);
      }
      if (
        spa.padding &&
        typeof spa.padding.minMinutes === "number" &&
        typeof spa.padding.maxMinutes === "number"
      ) {
        setPadding(clampSyncPadding(spa.padding.minMinutes, spa.padding.maxMinutes, "min"));
      }
      if (typeof spa.rawCode === "string") setRawCode(spa.rawCode);
      if (spa.joinOrigin && stationById.has(spa.joinOrigin)) {
        setJoinOrigin(spa.joinOrigin);
      }
      if (typeof spa.joinName === "string") setJoinName(spa.joinName);
    }
    setStateRestored(true);
  }, [activeSync, hydrated, stateRestored]);

  useEffect(() => {
    if (!stateRestored) return;
    writeSpaSlice("syncHome", {
      mobileTab,
      startOrigin,
      startName,
      startDest,
      moreOpen,
      nexusHint,
      padding,
      rawCode,
      joinOrigin,
      joinName,
    });
    if (activeSync) {
      writePersistentSlice("syncActiveTab", { mobileTab });
    }
  }, [
    activeSync,
    joinName,
    joinOrigin,
    mobileTab,
    moreOpen,
    nexusHint,
    padding,
    rawCode,
    startDest,
    startName,
    startOrigin,
    stateRestored,
  ]);

  useEffect(
    () =>
      subscribeSpaStateReset(() => {
        setStartOrigin(null);
        setStartName("");
        setStartDest(null);
        setMoreOpen(false);
        setNexusHint(null);
        setPadding({ ...DEFAULT_SYNC_PADDING });
        setRawCode("");
        setJoinOrigin(null);
        setJoinName("");
        setStartError(null);
        setJoinError(null);
        if (!activeSyncRef.current) {
          setMobileTab("start");
        }
      }),
    [],
  );

  const normalizedCode = normalizeShareCodeInput(rawCode);
  const codeValid = normalizedCode.length === 6;
  const sameStartStations = Boolean(startOrigin && startDest && startOrigin === startDest);

  const startAvailability = useSyncAvailabilityCheck({
    origin: startOrigin,
    destination: startDest ?? undefined,
    nexusHint: nexusHint ?? undefined,
    enabled: !SAMPLE_DATA_ONLY && !sameStartStations,
  });

  useEffect(() => {
    setPreviewSession(null);
    if (SAMPLE_DATA_ONLY || !codeValid) {
      setPreviewStatus("idle");
      return;
    }
    setPreviewStatus("loading");
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void getSyncSession(normalizedCode, { signal: controller.signal })
        .then((res) => {
          setPreviewSession(res.session);
          setPreviewStatus("loaded");
          router.prefetch(`/sync/${normalizedCode}`);
        })
        .catch((err: unknown) => {
          if (err instanceof ApiError && err.status === 404) {
            setPreviewSession(null);
            setPreviewStatus("not-found");
          } else if (!controller.signal.aborted) {
            setPreviewSession(null);
            setPreviewStatus("idle");
          }
        });
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [codeValid, normalizedCode, router]);

  const joinAvailability = useSyncAvailabilityCheck({
    origin: joinOrigin,
    code: normalizedCode,
    enabled:
      !SAMPLE_DATA_ONLY &&
      codeValid &&
      previewStatus === "loaded" &&
      previewSession !== null &&
      !previewSession.isLocked &&
      previewSession.riders.length < 4,
  });

  const handleStart = async (e: React.FormEvent) => {
    e.preventDefault();
    if (hasActiveSoloTrip) return;
    if (!startOrigin) {
      setStartError("Pick your starting station.");
      return;
    }
    if (startDest && startOrigin === startDest) {
      setStartError(ERROR_COPY.sameStations);
      return;
    }
    setStartError(null);

    if (SAMPLE_DATA_ONLY) {
      const targetCode = "W8T2N9";
      writeStoredRiderCredentials(targetCode, "rider-you");
      setActiveSync(targetCode, Date.now() + 4 * 3600_000);
      router.push(`/sync/${targetCode}`);
      return;
    }

    setStartBusy(true);
    try {
      const res = await createSyncSession({
        origin: startOrigin,
        label: startName.trim() || undefined,
        destination: startDest ?? undefined,
        nexusHint: nexusHint ?? undefined,
        priority: !nexusHint && startDest ? priority : undefined,
        padding,
      });
      writeStoredRiderCredentials(
        res.session.code,
        res.riderId,
        res.riderToken,
        res.session.expiresAtMs,
      );
      writeStoredSyncSession(res.session);
      setActiveSync(res.session.code, res.session.expiresAtMs);
      router.push(`/sync/${res.session.code}`);
    } catch (err) {
      setStartBusy(false);
      setStartError(
        err instanceof ApiError
          ? err.message
          : err instanceof Error && err.message === "Request timed out"
            ? "Server took too long to respond — check your connection and try again."
            : "Could not start sync session.",
      );
    }
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (hasActiveSoloTrip) return;
    if (!codeValid) {
      setJoinError("Enter a six-character sync code.");
      return;
    }
    if (!joinOrigin) {
      setJoinError("Pick your starting station.");
      return;
    }
    setJoinError(null);

    if (SAMPLE_DATA_ONLY) {
      writeStoredRiderCredentials(normalizedCode, "rider-maya");
      const resolvedDest = normalizedCode === "W8T2N9" ? "K7P4M2" : normalizedCode;
      setActiveSync(resolvedDest, Date.now() + 4 * 3600_000);
      router.push(`/sync/${resolvedDest}`);
      return;
    }

    setJoinBusy(true);
    try {
      const existingRiderId = readStoredRiderId(normalizedCode);
      if (existingRiderId) {
        const currentSession =
          previewSession ??
          (await getSyncSession(normalizedCode)
            .then((res) => res.session)
            .catch(() => null));
        if (currentSession && currentSession.riders.some((r) => r.id === existingRiderId)) {
          writeStoredSyncSession(currentSession);
          setActiveSync(currentSession.code, currentSession.expiresAtMs);
          router.push(`/sync/${normalizedCode}`);
          return;
        }
      }
      const joined = await joinSyncSession(normalizedCode, {
        origin: joinOrigin,
        label: joinName.trim() || undefined,
      });
      writeStoredRiderCredentials(
        normalizedCode,
        joined.riderId,
        joined.riderToken,
        joined.session.expiresAtMs,
      );
      writeStoredSyncSession(joined.session);
      setActiveSync(joined.session.code, joined.session.expiresAtMs);
      router.push(`/sync/${normalizedCode}`);
    } catch (err) {
      setJoinBusy(false);
      setJoinError(
        err instanceof ApiError
          ? err.message
          : err instanceof Error && err.message === "Request timed out"
            ? "Server took too long to respond — check your connection and try again."
            : "Could not join sync session.",
      );
    }
  };

  return (
    <div className={`container ${styles.page}`}>
      <header className={styles.pageHeader}>
        <h1 className="type-title">Train Sync</h1>
        <p className="type-body" style={{ color: "var(--text-2)", maxWidth: "60ch" }}>
          Up to 4 riders from different stations end up on the same train, with live re-planning
          when delays happen.
        </p>
      </header>

      {hasActiveSoloTrip && (
        <section className={styles.resumeBanner} role="status" aria-label="Active trip notice">
          <div className={styles.resumeMeta}>
            <div className={styles.resumeTitleRow}>
              <SignalGlyph tone="attention" size={9} />
              <span className="type-small-strong">
                End your active trip before starting or joining a Train Sync.
              </span>
            </div>
          </div>
          <div className={styles.resumeActions}>
            <ButtonLink href="/trip" variant="primary">
              Open active trip
            </ButtonLink>
          </div>
        </section>
      )}

      {activeSync && !startBusy && !joinBusy && (
        <section className={styles.resumeBanner} aria-label="Active sync">
          <div className={styles.resumeMeta}>
            <div className={styles.resumeTitleRow}>
              <SignalGlyph tone="fine" size={9} />
              <span className="type-body-strong tnum">
                Active sync {formatShareCode(activeSync.code)}
              </span>
            </div>
            <span className="type-small" style={{ color: "var(--text-2)" }}>
              Expires at {formatEpochClockTime(activeSync.expiresAtMs)}
            </span>
          </div>
          <div className={styles.resumeActions}>
            <ButtonLink href={`/sync/${activeSync.code}`} variant="primary">
              Resume
            </ButtonLink>
            <Button
              variant="quiet"
              onClick={() => {
                if (!SAMPLE_DATA_ONLY) {
                  void unregisterSyncPush(activeSync.code);
                  const rId = readStoredRiderId(activeSync.code);
                  const rTok = readStoredRiderToken(activeSync.code);
                  if (rId && rTok) {
                    void removeSyncRider(activeSync.code, rId, rTok).catch(() => {});
                  }
                }
                clearStoredRiderCredentials(activeSync.code);
                clearStoredSyncSession(activeSync.code);
                clearActiveSync(activeSync.code);
                showToast("Left sync");
              }}
            >
              Leave
            </Button>
          </div>
        </section>
      )}

      <div className={styles.mobileTabs}>
        <SegmentedControl
          ariaLabel="Sync action"
          options={[
            { value: "start", label: "Start" },
            { value: "join", label: "Join" },
          ]}
          value={mobileTab}
          onChange={(val) => {
            userPickedTabRef.current = true;
            setMobileTab(val as "start" | "join");
          }}
          className={styles.mobileSegmented}
        />
      </div>

      <div className={styles.panelsGrid}>
        {/* Start a sync */}
        <form
          onSubmit={handleStart}
          className={`${styles.panel} ${mobileTab !== "start" ? styles.panelHiddenMobile : ""}`}
        >
          <h2 className={`type-heading ${styles.panelTitle}`}>Start a sync</h2>

          <StationPicker
            label="Your station"
            value={startOrigin}
            excludeStationIds={startDest ? [startDest] : []}
            onSelect={(id) => {
              setStartOrigin(id);
              setStartError(null);
            }}
          />

          <TextInput
            label="Your name"
            placeholder="Shown to the group"
            value={startName}
            onChange={(e) => setStartName(e.target.value)}
          />

          <StationPicker
            label="Where are you going"
            placeholder="Search destination (optional)"
            value={startDest}
            excludeStationIds={startOrigin ? [startOrigin] : []}
            allowClear
            onClear={() => {
              setStartDest(null);
              setStartError(null);
            }}
            onSelect={(id) => {
              setStartDest(id);
              setStartError(null);
            }}
          />

          <StationPicker
            label="Meeting station (optional)"
            placeholder="Any best transfer station"
            value={nexusHint}
            allowClear
            onClear={() => setNexusHint(null)}
            onSelect={(id) => setNexusHint(id)}
          />

          {!nexusHint && startDest && (
            <div className={styles.bufferField}>
              <span className="type-small" style={{ color: "var(--text-2)" }}>
                Auto route priority
              </span>
              <SegmentedControl
                ariaLabel="Auto route priority"
                value={priority}
                onChange={setPriority}
                options={[
                  { value: "meet-asap", label: "Meet ASAP" },
                  { value: "fastest", label: "Fastest arrival" },
                ]}
              />
            </div>
          )}

          <div>
            <Button
              variant="quiet"
              onClick={() => setMoreOpen((v) => !v)}
              aria-expanded={moreOpen}
              style={{ paddingInline: 0 }}
            >
              <span>More options</span>
              {moreOpen ? (
                <ChevronUp size={16} strokeWidth={1.5} aria-hidden="true" />
              ) : (
                <ChevronDown size={16} strokeWidth={1.5} aria-hidden="true" />
              )}
            </Button>

            {moreOpen && (
              <div className={styles.moreOptions}>
                <div className={styles.bufferField}>
                  <span className="type-small" style={{ color: "var(--text-2)" }}>
                    Buffer at meeting station (min)
                  </span>

                  <div className={styles.bufferSteppers}>
                    {(
                      [
                        {
                          key: "min",
                          label: "Min",
                          value: padding.minMinutes,
                          minLimit: SYNC_PADDING_MIN_LIMIT,
                          maxCap: SYNC_PADDING_MIN_CAP,
                        },
                        {
                          key: "max",
                          label: "Max",
                          value: padding.maxMinutes,
                          minLimit: SYNC_PADDING_MAX_LIMIT,
                          maxCap: SYNC_PADDING_MAX_CAP,
                        },
                      ] as const
                    ).map(({ key, label, value, minLimit, maxCap }) => {
                      const draftVal = draftPadding[key];
                      const commit = (raw: string) => {
                        setDraftPadding((prev) => ({ ...prev, [key]: null }));
                        const parsed = Number.parseInt(raw, 10);
                        if (Number.isNaN(parsed)) return;
                        setPadding((cur) =>
                          clampSyncPadding(
                            key === "min" ? parsed : cur.minMinutes,
                            key === "max" ? parsed : cur.maxMinutes,
                            key,
                          ),
                        );
                      };
                      const stepBy = (delta: number) => {
                        setDraftPadding((prev) => ({ ...prev, [key]: null }));
                        setPadding((cur) =>
                          clampSyncPadding(
                            key === "min" ? cur.minMinutes + delta : cur.minMinutes,
                            key === "max" ? cur.maxMinutes + delta : cur.maxMinutes,
                            key,
                          ),
                        );
                      };

                      return (
                        <div key={key} className={styles.stepperCol}>
                          <label
                            htmlFor={`sync-buffer-${key}`}
                            className="type-micro"
                            style={{ color: "var(--text-3)" }}
                          >
                            {label}
                          </label>
                          <div className={styles.stepperBox}>
                            <button
                              type="button"
                              className={styles.stepperBtn}
                              aria-label={`Decrease ${label.toLowerCase()} buffer`}
                              disabled={value <= minLimit}
                              onClick={() => stepBy(-1)}
                            >
                              <Minus size={16} strokeWidth={1.75} aria-hidden="true" />
                            </button>
                            <input
                              id={`sync-buffer-${key}`}
                              type="number"
                              inputMode="numeric"
                              min={minLimit}
                              max={maxCap}
                              step={1}
                              value={draftVal ?? String(value)}
                              className={`${styles.stepperInput} tnum`}
                              aria-label={`${label} buffer minutes`}
                              onChange={(e) => {
                                const cleaned = e.target.value.replace(/\D/g, "");
                                setDraftPadding((prev) => ({ ...prev, [key]: cleaned }));
                                if (cleaned !== "") {
                                  const parsed = Number.parseInt(cleaned, 10);
                                  if (
                                    !Number.isNaN(parsed) &&
                                    parsed >= minLimit &&
                                    parsed <= maxCap
                                  ) {
                                    setPadding((cur) =>
                                      clampSyncPadding(
                                        key === "min" ? parsed : cur.minMinutes,
                                        key === "max" ? parsed : cur.maxMinutes,
                                        key,
                                      ),
                                    );
                                  }
                                }
                              }}
                              onBlur={(e) => commit(e.target.value)}
                            />
                            <button
                              type="button"
                              className={styles.stepperBtn}
                              aria-label={`Increase ${label.toLowerCase()} buffer`}
                              disabled={value >= maxCap}
                              onClick={() => stepBy(1)}
                            >
                              <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>

          <SyncAvailabilityNotice
            availability={startAvailability}
            onUseStation={(id) => {
              setStartOrigin(id);
              setStartError(null);
            }}
            onUseNexus={(id) => {
              setNexusHint(id);
              if (id !== null) setMoreOpen(true);
            }}
          />

          {(sameStartStations || startError) && (
            <p className="type-small" style={{ color: "var(--signal-critical)" }} role="alert">
              {sameStartStations ? ERROR_COPY.sameStations : startError}
            </p>
          )}

          <div className={styles.panelAction}>
            <Button
              type="submit"
              variant="primary"
              mobileLarge
              disabled={
                hasActiveSoloTrip ||
                startBusy ||
                sameStartStations ||
                (startAvailability !== null && !startAvailability.canProceed)
              }
            >
              {startBusy ? "Starting sync..." : "Start a sync"}
            </Button>
          </div>
        </form>

        {/* Join with a code */}
        <form
          onSubmit={handleJoin}
          className={`${styles.panel} ${mobileTab !== "join" ? styles.panelHiddenMobile : ""}`}
        >
          <h2 className={`type-heading ${styles.panelTitle}`}>Join with a code</h2>

          <TextInput
            label="Sync code or link"
            placeholder="K7P 4M2"
            value={rawCode}
            onChange={(e) => {
              setRawCode(e.target.value);
              setJoinError(null);
            }}
            className="tnum"
          />

          {codeValid && (
            <>
              <SyncRoomPreviewCard
                status={previewStatus}
                code={normalizedCode}
                session={previewSession}
              />

              <StationPicker
                label="Your station"
                value={joinOrigin}
                onSelect={(id) => {
                  setJoinOrigin(id);
                  setJoinError(null);
                }}
              />

              <TextInput
                label="Your name"
                placeholder="Shown to the group"
                value={joinName}
                onChange={(e) => setJoinName(e.target.value)}
              />

              <SyncAvailabilityNotice
                availability={joinAvailability}
                onUseStation={(id) => {
                  setJoinOrigin(id);
                  setJoinError(null);
                }}
              />
            </>
          )}

          {joinError && (
            <p className="type-small" style={{ color: "var(--signal-critical)" }} role="alert">
              {joinError}
            </p>
          )}

          <div className={styles.panelAction}>
            <Button
              type="submit"
              variant={codeValid ? "primary" : "secondary"}
              mobileLarge
              disabled={
                hasActiveSoloTrip ||
                joinBusy ||
                previewStatus === "not-found" ||
                (previewSession !== null &&
                  (previewSession.isLocked || previewSession.riders.length >= 4)) ||
                (joinAvailability !== null && !joinAvailability.canProceed)
              }
            >
              {joinBusy ? "Joining sync..." : "Join sync"}
            </Button>
          </div>
        </form>
      </div>

      {/* Design-state preview links for rapid fixture inspection */}
      {SAMPLE_DATA_ONLY && (
        <section className={styles.previewStrip} aria-label="Sync UI state previews">
          <span className="type-small" style={{ color: "var(--text-3)" }}>
            UI state previews
          </span>
          <div className={styles.previewLinks}>
            {SYNC_PREVIEW_LINKS.map((item) => (
              <Link
                key={item.code}
                href={`/sync/${item.code}`}
                className="type-small hairline-link"
              >
                {item.label}
              </Link>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
