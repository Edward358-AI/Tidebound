import { DARK_TOKENS, SITE_METADATA, TAGLINE } from "@tidebound/bart-ui";
import { ImageResponse } from "next/og";

import { lineById, stationById } from "@/lib/bart-static";
import { OG_SIZE, OgFrame } from "@/lib/og-helpers";

export const alt = "Station departures";
export const size = OG_SIZE;
export const contentType = "image/png";

export default async function StationOpenGraphImage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const station = stationById.get(id.toUpperCase());
  const title = station ? station.name : "Station departures";
  const lineColors = (station?.lines ?? ["yellow", "red", "green", "blue"])
    .map((lid) => lineById.get(lid))
    .filter((l) => l && l.kind === "rail")
    .map((l) => l!.color);

  return new ImageResponse(
    <OgFrame
      headline={title}
      subline={station ? SITE_METADATA.stationDescription(station.name) : TAGLINE}
      rightVisual={
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-start",
            gap: "20px",
            width: "100%",
          }}
        >
          <div style={{ display: "flex", gap: "12px" }}>
            {lineColors.map((color, idx) => (
              <div
                key={`${color}-${idx}`}
                style={{
                  width: "48px",
                  height: "10px",
                  borderRadius: "6px",
                  backgroundColor: color,
                }}
              />
            ))}
          </div>
          <svg width="320" height="120" viewBox="0 0 320 120" fill="none">
            <line
              x1="20"
              y1="60"
              x2="300"
              y2="60"
              stroke={DARK_TOKENS.borderStrong}
              strokeWidth="4"
            />
            <circle
              cx="160"
              cy="60"
              r="14"
              fill={DARK_TOKENS.bg}
              stroke={DARK_TOKENS.text1}
              strokeWidth="5"
            />
          </svg>
        </div>
      }
    />,
    size,
  );
}
