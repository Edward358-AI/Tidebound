"use client";

import { Suspense, useLayoutEffect, useRef } from "react";

import { MapView } from "@/components/pages/MapView";

import { usePersistentMapSlot } from "./PersistentMapHost";
import styles from "./Shell.module.css";

/**
 * Placeholder slot inside `/map`'s `<main>` flex column where PersistentMapProvider attaches
 * the live MapView DOM host (falling back to a normal mount in isolated tests).
 */
export function PersistentMapSlot() {
  const registerSlot = usePersistentMapSlot();
  const slotRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!registerSlot) return;
    registerSlot(slotRef.current);
    return () => {
      registerSlot(null);
    };
  }, [registerSlot]);

  if (!registerSlot) {
    return (
      <Suspense fallback={<div style={{ height: "calc(100dvh - 64px)" }} />}>
        <MapView />
      </Suspense>
    );
  }

  return <div ref={slotRef} className={styles.mapSlot} />;
}
