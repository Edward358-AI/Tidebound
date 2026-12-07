"use client";

import { usePathname } from "next/navigation";
import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { MapView } from "@/components/pages/MapView";

import styles from "./Shell.module.css";

type RegisterSlotFn = (el: HTMLDivElement | null) => void;

const PersistentMapContext = createContext<RegisterSlotFn | null>(null);

export function usePersistentMapSlot(): RegisterSlotFn | null {
  return useContext(PersistentMapContext);
}

/**
 * Keeps the MapLibre-backed MapView mounted in RootLayout once `/map` has been visited,
 * reparenting its single host element into `/map`'s `<main>` slot when active and parking it
 * invisibly (with polling/tweening paused and `inert` set) on all other routes.
 */
export function PersistentMapProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? "/";
  const isMapRoute = pathname === "/map";
  const [hasMountedMap, setHasMountedMap] = useState(isMapRoute);
  const parkingRef = useRef<HTMLDivElement>(null);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const [hostEl, setHostEl] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (isMapRoute) setHasMountedMap(true);
  }, [isMapRoute]);

  useEffect(() => {
    if (!hasMountedMap || hostEl) return;
    const el = document.createElement("div");
    el.className = styles.persistentMapHost ?? "";
    setHostEl(el);
  }, [hasMountedMap, hostEl]);

  const attachHost = useCallback(
    (slotEl: HTMLDivElement | null, active: boolean) => {
      if (!hostEl) return;
      const target = active && slotEl ? slotEl : parkingRef.current;
      if (target && hostEl.parentElement !== target) {
        target.appendChild(hostEl);
      }
      hostEl.inert = !active;
      hostEl.setAttribute("aria-hidden", active ? "false" : "true");
    },
    [hostEl],
  );

  const registerSlot = useCallback(
    (el: HTMLDivElement | null) => {
      slotRef.current = el;
      attachHost(el, pathname === "/map");
    },
    [attachHost, pathname],
  );

  useLayoutEffect(() => {
    attachHost(slotRef.current, isMapRoute);
  }, [attachHost, isMapRoute]);

  return (
    <PersistentMapContext.Provider value={registerSlot}>
      {children}
      {hasMountedMap && (
        <>
          <div ref={parkingRef} className={styles.persistentMapParking} aria-hidden="true" />
          {hostEl &&
            createPortal(
              <Suspense fallback={<div style={{ height: "100%" }} />}>
                <MapView active={isMapRoute} />
              </Suspense>,
              hostEl,
            )}
        </>
      )}
    </PersistentMapContext.Provider>
  );
}
