import { SITE_METADATA } from "@tidebound/bart-ui";
import type { Metadata } from "next";

import { HomeView } from "@/components/pages/HomeView";
import { AppShell } from "@/components/shell/AppShell";
import { buildPageMetadata, getSiteUrl, serializeJsonLd } from "@/lib/seo";

export const metadata: Metadata = buildPageMetadata({
  title: SITE_METADATA.homeTitle,
  description: SITE_METADATA.defaultDescription,
  path: "/",
  absoluteTitle: true,
});

export default function HomePage() {
  const siteUrl = getSiteUrl();
  const webAppJsonLd = serializeJsonLd({
    "@context": "https://schema.org",
    "@type": "WebApplication",
    name: SITE_METADATA.defaultTitle,
    url: siteUrl,
    description: SITE_METADATA.defaultDescription,
    applicationCategory: "TravelApplication",
    operatingSystem: "Web",
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
  });

  return (
    <AppShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: webAppJsonLd }} />
      <HomeView />
    </AppShell>
  );
}
