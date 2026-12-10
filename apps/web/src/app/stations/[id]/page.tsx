import { SITE_METADATA } from "@tidebound/bart-ui";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { StationDetailView } from "@/components/pages/StationDetailView";
import { AppShell } from "@/components/shell/AppShell";
import { allStations, stationById } from "@/lib/bart-static";
import { getStationPlatformsWithLines, getStationTimetable } from "@/lib/bart-timetable";
import { buildPageMetadata, getSiteUrl, serializeJsonLd } from "@/lib/seo";

export function generateStaticParams(): Array<{ id: string }> {
  return allStations.map((station) => ({ id: station.id }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const station = stationById.get(id.toUpperCase());
  if (!station) {
    return {
      title: "Station not found",
      robots: { index: false, follow: false },
    };
  }
  return buildPageMetadata({
    title: SITE_METADATA.stationTitle(station.name),
    description: SITE_METADATA.stationDescription(station.name),
    path: `/stations/${station.id}`,
  });
}

export default async function StationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const station = stationById.get(id.toUpperCase());
  if (!station) {
    notFound();
  }

  const platforms = getStationPlatformsWithLines(station.id);
  const timetableGroups = getStationTimetable(station.id);
  const stationJsonLd = serializeJsonLd({
    "@context": "https://schema.org",
    "@type": "TrainStation",
    name: `${station.name} BART Station`,
    url: `${getSiteUrl()}/stations/${station.id}`,
    geo: {
      "@type": "GeoCoordinates",
      latitude: station.lat,
      longitude: station.lng,
    },
  });

  return (
    <AppShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: stationJsonLd }} />
      <StationDetailView
        station={station}
        platforms={platforms}
        timetableGroups={timetableGroups}
      />
    </AppShell>
  );
}
