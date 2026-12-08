import { SITE_METADATA, STORAGE_KEYS } from "@tidebound/bart-ui";
import type { Metadata } from "next";
import { JetBrains_Mono, Manrope } from "next/font/google";
import type { ReactNode } from "react";

import { PersistentMapProvider } from "@/components/shell/PersistentMapHost";
import { ServiceWorkerRegistrar } from "@/components/shell/ServiceWorkerRegistrar";
import { WebAnalytics } from "@/components/shell/WebAnalytics";
import { ActiveTripProvider } from "@/lib/active-trip";
import { LiveDataProvider } from "@/lib/live-data";
import { PreferencesProvider } from "@/lib/preferences";
import { getSiteUrl } from "@/lib/seo";

import "./globals.css";

const manrope = Manrope({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-sans",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["500", "600"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  // Link previews need absolute URLs. On Vercel, fall back to the project's production domain.
  metadataBase: new URL(getSiteUrl()),
  applicationName: SITE_METADATA.defaultTitle,
  title: {
    default: SITE_METADATA.defaultTitle,
    template: "%s | Tidebound",
  },
  description: SITE_METADATA.defaultDescription,
  keywords: [
    "BART",
    "BART tracker",
    "BART live map",
    "BART departures",
    "BART trip planner",
    "Bay Area Rapid Transit",
    "Tidebound",
    "Train Sync",
  ],
  robots: {
    index: true,
    follow: true,
  },
  openGraph: {
    type: "website",
    siteName: SITE_METADATA.defaultTitle,
    locale: "en_US",
    title: SITE_METADATA.defaultTitle,
    description: SITE_METADATA.defaultDescription,
  },
  twitter: {
    card: "summary_large_image",
    title: SITE_METADATA.defaultTitle,
    description: SITE_METADATA.defaultDescription,
  },
  appleWebApp: {
    capable: true,
    title: "Tidebound",
    statusBarStyle: "black-translucent",
  },
};

const THEME_INIT_SCRIPT = `(function(){try{var k=${JSON.stringify(STORAGE_KEYS.theme)};var m=localStorage.getItem(k)||"dark";var t=m==="system"?(window.matchMedia("(prefers-color-scheme: light)").matches?"light":"dark"):(m==="light"?"light":"dark");document.documentElement.dataset.theme=t;document.documentElement.style.colorScheme=t;var meta=document.querySelector('meta[name="theme-color"]');if(meta)meta.setAttribute("content",t==="light"?"#FFFFFF":"#000000");}catch(e){}})();`;

function toOrigin(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

export default function RootLayout({ children }: { children: ReactNode }) {
  const apiOrigin = toOrigin(process.env.NEXT_PUBLIC_API_URL);
  const tilesOrigin = toOrigin(process.env.NEXT_PUBLIC_MAP_TILES_URL);
  const preconnectOrigins = [apiOrigin, tilesOrigin].filter(
    (origin, idx, arr): origin is string => Boolean(origin) && arr.indexOf(origin) === idx,
  );

  return (
    <html
      lang="en"
      data-theme="dark"
      className={`${manrope.variable} ${jetbrainsMono.variable}`}
      suppressHydrationWarning
    >
      <head>
        <meta name="theme-color" content="#000000" />
        {preconnectOrigins.map((origin) => (
          <link key={origin} rel="preconnect" href={origin} crossOrigin="anonymous" />
        ))}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>
        <PreferencesProvider>
          <LiveDataProvider>
            <ActiveTripProvider>
              <PersistentMapProvider>{children}</PersistentMapProvider>
            </ActiveTripProvider>
          </LiveDataProvider>
        </PreferencesProvider>
        <ServiceWorkerRegistrar />
        <WebAnalytics />
      </body>
    </html>
  );
}
