import { SITE_METADATA, TAGLINE } from "@tidebound/bart-ui";
import { ImageResponse } from "next/og";

import { railLines } from "@/lib/bart-static";
import { OG_SIZE, OgFrame } from "@/lib/og-helpers";

// The card keeps the short tagline; the long search description would crowd it.
export const alt = `${SITE_METADATA.defaultTitle} — ${TAGLINE}`;
export const size = OG_SIZE;
export const contentType = "image/png";

export default function OpenGraphImage() {
  return new ImageResponse(
    <OgFrame
      headline={SITE_METADATA.defaultTitle}
      subline={TAGLINE}
      rightVisual={
        <svg width="360" height="440" viewBox="0 0 360 440" fill="none">
          {railLines.map((line, i) => {
            const x = 90 + i * 32;
            return (
              <path
                key={line.id}
                d={`M ${x} 20 L ${x} 310 L ${x + 40} 350 L ${x + 40} 420`}
                stroke={line.color}
                strokeWidth="8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            );
          })}
        </svg>
      }
    />,
    size,
  );
}
