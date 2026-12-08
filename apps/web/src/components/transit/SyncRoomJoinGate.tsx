"use client";

import type { StationId } from "@tidebound/bart-data";
import type { SyncAvailabilityResult } from "@tidebound/bart-math";
import Link from "next/link";
import type { FormEvent } from "react";

import styles from "@/components/pages/SyncRoomView.module.css";
import { SyncAvailabilityNotice, SyncRoomPreviewCard } from "@/components/transit/SyncComponents";
import { Button } from "@/components/ui/Button";
import { StationPicker } from "@/components/ui/StationPicker";
import { TextInput } from "@/components/ui/TextInput";
import { formatShareCode } from "@/lib/format";
import type { SyncSession } from "@/lib/types";

export interface SyncRoomJoinGateProps {
  session: SyncSession;
  joinOrigin: StationId | null;
  joinName: string;
  joinError: string | null;
  joinBusy: boolean;
  joinAvailability: SyncAvailabilityResult | null;
  blockedByActiveTrip?: boolean;
  onSelectOrigin: (stationId: StationId) => void;
  onChangeName: (name: string) => void;
  onSubmit: (e: FormEvent) => void;
  onWatchOnly: () => void;
}

/**
 * Pre-join and watch-only gate rendered when a visitor opens an unlocked, non-full
 * Train Sync link without yet being a participant.
 */
export function SyncRoomJoinGate({
  session,
  joinOrigin,
  joinName,
  joinError,
  joinBusy,
  joinAvailability,
  blockedByActiveTrip = false,
  onSelectOrigin,
  onChangeName,
  onSubmit,
  onWatchOnly,
}: SyncRoomJoinGateProps) {
  return (
    <div className={`container ${styles.page}`}>
      <h1 className="type-title">Join sync {formatShareCode(session.code)}</h1>
      <form onSubmit={onSubmit} className={styles.joinFallbackCard}>
        <SyncRoomPreviewCard status="loaded" code={session.code} session={session} />
        <StationPicker label="Your station" value={joinOrigin} onSelect={onSelectOrigin} />
        <TextInput
          label="Your name"
          placeholder="Shown to the group"
          value={joinName}
          onChange={(e) => onChangeName(e.target.value)}
        />
        <SyncAvailabilityNotice availability={joinAvailability} onUseStation={onSelectOrigin} />
        {joinError && (
          <p className="type-small" style={{ color: "var(--signal-critical)" }} role="alert">
            {joinError}
          </p>
        )}
        {blockedByActiveTrip && (
          <p className="type-small" style={{ color: "var(--signal-attention)" }} role="status">
            End your active trip before starting or joining a Train Sync.{" "}
            <Link href="/trip" className="type-small-strong hairline-link">
              Open active trip
            </Link>
          </p>
        )}
        <div className={styles.rightActions}>
          <Button
            type="submit"
            variant="primary"
            mobileLarge
            disabled={
              blockedByActiveTrip ||
              joinBusy ||
              session.isLocked ||
              session.riders.length >= 4 ||
              (joinAvailability !== null && !joinAvailability.canProceed)
            }
          >
            {joinBusy ? "Joining sync..." : "Join sync"}
          </Button>
          {session.riders.length >= 2 && (
            <Button variant="quiet" onClick={onWatchOnly}>
              Just watch live plan
            </Button>
          )}
        </div>
      </form>
    </div>
  );
}
