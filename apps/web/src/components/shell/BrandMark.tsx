"use client";

import { APP_ICON_VIEWBOX, BRAND_COLORS, MARK_GEOMETRY, MARK_VIEWBOX } from "@tidebound/bart-ui";

import { usePreferences } from "@/lib/preferences";

export interface BrandMarkProps {
  variant?: "auto" | "color" | "app-icon" | "mono";
  size?: number;
  className?: string;
}

export function BrandMark({ variant = "auto", size = 24, className = "" }: BrandMarkProps) {
  const { resolvedTheme } = usePreferences();

  const effectiveVariant =
    variant === "auto"
      ? size < 24
        ? resolvedTheme === "light"
          ? "mono"
          : "color"
        : resolvedTheme === "light"
          ? "app-icon"
          : "color"
      : variant;

  const isAppIcon = effectiveVariant === "app-icon";
  const isMono = effectiveVariant === "mono";

  const blueStroke = isMono ? "currentColor" : BRAND_COLORS.blue;
  const yellowStroke = isMono ? "currentColor" : BRAND_COLORS.yellow;

  return (
    <svg
      width={size}
      height={size}
      viewBox={isAppIcon ? APP_ICON_VIEWBOX : MARK_VIEWBOX}
      fill="none"
      aria-hidden="true"
      className={className}
      style={{ display: "block", flexShrink: 0 }}
    >
      {isAppIcon && (
        <rect
          x={MARK_GEOMETRY.appIconTile.x}
          y={MARK_GEOMETRY.appIconTile.y}
          width={MARK_GEOMETRY.appIconTile.width}
          height={MARK_GEOMETRY.appIconTile.height}
          rx={MARK_GEOMETRY.appIconTile.rx}
          ry={MARK_GEOMETRY.appIconTile.ry}
          fill={MARK_GEOMETRY.appIconTile.fill}
        />
      )}
      <rect
        x={MARK_GEOMETRY.cabRect.x}
        y={MARK_GEOMETRY.cabRect.y}
        width={MARK_GEOMETRY.cabRect.width}
        height={MARK_GEOMETRY.cabRect.height}
        rx={MARK_GEOMETRY.cabRect.rx}
        stroke={blueStroke}
        strokeWidth={MARK_GEOMETRY.cabRect.strokeWidth}
      />
      <rect
        x={MARK_GEOMETRY.windshieldRect.x}
        y={MARK_GEOMETRY.windshieldRect.y}
        width={MARK_GEOMETRY.windshieldRect.width}
        height={MARK_GEOMETRY.windshieldRect.height}
        rx={MARK_GEOMETRY.windshieldRect.rx}
        stroke={yellowStroke}
        strokeWidth={MARK_GEOMETRY.windshieldRect.strokeWidth}
      />
      {MARK_GEOMETRY.headlights.map((hl, idx) => (
        <circle key={idx} cx={hl.cx} cy={hl.cy} r={hl.r} fill={yellowStroke} />
      ))}
      {MARK_GEOMETRY.rails.map((rail, idx) => (
        <line
          key={idx}
          x1={rail.x1}
          y1={rail.y1}
          x2={rail.x2}
          y2={rail.y2}
          stroke={blueStroke}
          strokeWidth={MARK_GEOMETRY.railStrokeWidth}
          strokeLinecap="round"
        />
      ))}
    </svg>
  );
}

export function BrandLockup({ className = "" }: { className?: string }) {
  return (
    <span
      className={className}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "8px",
      }}
    >
      <BrandMark variant="auto" size={24} />
      <span
        style={{
          fontSize: "20px",
          lineHeight: "24px",
          fontWeight: 600,
          letterSpacing: "-0.03em",
          color: "var(--text-1)",
        }}
      >
        tidebound
      </span>
    </span>
  );
}
