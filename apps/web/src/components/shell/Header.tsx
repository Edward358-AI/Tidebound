"use client";

import { Bell, Settings } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

import { useActiveTrip } from "@/lib/active-trip";
import { useActiveSync, useClockNowMs, usePreferences } from "@/lib/preferences";
import {
  PREVIOUS_NOTIFICATION_ROUTE_STORAGE_KEY,
  readStoredPreviousRoute,
  resolveNotificationBellHref,
  resolveSettingsGearHref,
  shouldRecordPreviousNotificationRoute,
  shouldRecordPreviousRoute,
  writeStoredPreviousRoute,
} from "@/lib/settings-navigation";

import { BrandLockup, BrandMark } from "./BrandMark";
import { FreshnessPill } from "./FreshnessPill";
import styles from "./Shell.module.css";
import { ThemeToggle } from "./ThemeToggle";

const NAV_ITEMS: ReadonlyArray<{ href: string; label: string; desktopOnly?: boolean }> = [
  { href: "/sync", label: "Sync" },
  { href: "/plan", label: "Plan" },
  { href: "/departures", label: "Departures" },
  { href: "/map", label: "Map" },
  { href: "/alerts", label: "Advisories" },
  { href: "/notifications", label: "Alerts", desktopOnly: true },
  { href: "/settings", label: "Settings", desktopOnly: true },
];

function mobileRouteTitle(pathname: string): string {
  if (pathname === "/sync" || pathname.startsWith("/sync/")) return "Train Sync";
  if (pathname === "/trip" || pathname.startsWith("/trip/")) return "Active trip";
  if (pathname === "/plan" || pathname.startsWith("/plan/")) return "Plan";
  if (pathname === "/departures") return "Departures";
  if (pathname === "/stations" || pathname.startsWith("/stations/")) return "Stations";
  if (pathname === "/map") return "Map";
  if (pathname === "/alerts") return "Advisories";
  if (pathname === "/notifications" || pathname.startsWith("/notifications/")) return "Alerts";
  if (pathname === "/settings") return "Settings";
  if (pathname === "/privacy") return "Privacy";
  if (pathname === "/terms") return "Terms";
  return "tidebound";
}

function isRouteActive(pathname: string, href: string): boolean {
  if (href === "/departures") {
    return pathname.startsWith("/departures") || pathname.startsWith("/stations");
  }
  if (href === "/plan") {
    return (
      pathname === "/plan" ||
      pathname.startsWith("/plan/") ||
      pathname === "/trip" ||
      pathname.startsWith("/trip/")
    );
  }
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function Header() {
  const pathname = usePathname() ?? "/";
  const activeSync = useActiveSync();
  const { hasActiveSoloTrip } = useActiveTrip();
  const nowMs = useClockNowMs();
  const { hydrated, stopAlarms } = usePreferences();
  const [scrolled, setScrolled] = useState(false);
  const [previousRoute, setPreviousRoute] = useState<string | null>(null);
  const [previousNotifRoute, setPreviousNotifRoute] = useState<string | null>(null);
  const syncHref = activeSync ? `/sync/${activeSync.code}` : "/sync";
  const isSettingsPage = pathname === "/settings" || pathname.startsWith("/settings/");
  const isNotificationsPage =
    pathname === "/notifications" || pathname.startsWith("/notifications/");
  const settingsGearHref = resolveSettingsGearHref(pathname, previousRoute);
  const notificationBellHref = resolveNotificationBellHref(pathname, previousNotifRoute);

  const validActiveSync = hydrated && activeSync && (nowMs <= 0 || activeSync.expiresAtMs > nowMs);
  const hasUpcomingAlerts =
    hydrated &&
    (stopAlarms.some((alarm) => alarm.state === "ARMED" || alarm.state === "FIRED") ||
      Boolean(validActiveSync) ||
      hasActiveSoloTrip);

  useEffect(() => {
    const fullRoute = `${window.location.pathname}${window.location.search}`;
    if (shouldRecordPreviousRoute(pathname)) {
      const routeToSave = shouldRecordPreviousRoute(fullRoute) ? fullRoute : pathname;
      setPreviousRoute(routeToSave);
      writeStoredPreviousRoute(window.sessionStorage, routeToSave);
    } else {
      const stored = readStoredPreviousRoute(window.sessionStorage);
      if (stored) {
        setPreviousRoute(stored);
      }
    }

    if (shouldRecordPreviousNotificationRoute(pathname)) {
      const routeToSave = shouldRecordPreviousNotificationRoute(fullRoute) ? fullRoute : pathname;
      setPreviousNotifRoute(routeToSave);
      writeStoredPreviousRoute(
        window.sessionStorage,
        routeToSave,
        PREVIOUS_NOTIFICATION_ROUTE_STORAGE_KEY,
        shouldRecordPreviousNotificationRoute,
      );
    } else {
      const stored = readStoredPreviousRoute(
        window.sessionStorage,
        PREVIOUS_NOTIFICATION_ROUTE_STORAGE_KEY,
        shouldRecordPreviousNotificationRoute,
      );
      if (stored) {
        setPreviousNotifRoute(stored);
      }
    }
  }, [pathname]);

  useEffect(() => {
    const onScroll = () => {
      setScrolled(window.scrollY > 8);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <header className={`${styles.header} ${scrolled ? styles.headerScrolled : ""}`}>
      <div className={`container ${styles.headerInner}`}>
        <div className={styles.headerLeft}>
          <Link href="/" aria-label="Tidebound home" className={styles.desktopBrand}>
            <BrandLockup />
          </Link>

          <Link href="/" aria-label="Tidebound home" className={styles.mobileBrand}>
            <BrandMark variant="auto" size={20} />
            <span className={styles.mobileBrandText}>{mobileRouteTitle(pathname)}</span>
          </Link>

          <nav className={styles.desktopNav} aria-label="Primary">
            {NAV_ITEMS.map((item) => {
              const active = isRouteActive(pathname, item.href);
              const showDot = item.href === "/notifications" && hasUpcomingAlerts;
              return (
                <Link
                  key={item.href}
                  href={item.href === "/sync" ? syncHref : item.href}
                  aria-current={active ? "page" : undefined}
                  className={`${styles.navLink} ${active ? styles.navLinkActive : ""} ${
                    item.desktopOnly ? styles.navLinkDesktopOnly : ""
                  }`}
                >
                  <span>{item.label}</span>
                  {showDot && <span className={styles.navAlertDot} aria-hidden="true" />}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className={styles.headerRight}>
          <FreshnessPill />
          <div className={styles.headerIconGroup}>
            <Link
              href={notificationBellHref}
              aria-label={
                isNotificationsPage
                  ? "Back from alerts"
                  : hasUpcomingAlerts
                    ? "Alerts, active reminders"
                    : "Alerts"
              }
              aria-current={isNotificationsPage ? "page" : undefined}
              className={`${styles.settingsGearLink} ${
                isNotificationsPage ? styles.settingsGearActive : ""
              }`}
            >
              <span className={styles.settingsGearBox}>
                <Bell size={20} strokeWidth={1.5} aria-hidden="true" />
                {hasUpcomingAlerts && <span className={styles.headerBellDot} aria-hidden="true" />}
              </span>
            </Link>
            <Link
              href={settingsGearHref}
              aria-label={isSettingsPage ? "Back from settings" : "Settings"}
              aria-current={isSettingsPage ? "page" : undefined}
              className={`${styles.settingsGearLink} ${
                isSettingsPage ? styles.settingsGearActive : ""
              }`}
            >
              <span className={styles.settingsGearBox}>
                <Settings size={20} strokeWidth={1.5} aria-hidden="true" />
              </span>
            </Link>
            <ThemeToggle />
          </div>
        </div>
      </div>
    </header>
  );
}
