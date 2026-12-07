import { ERROR_COPY, getLineCssColor } from "@tidebound/bart-ui";
import type { Metadata } from "next";
import Link from "next/link";

import { AppShell } from "@/components/shell/AppShell";
import { ButtonLink } from "@/components/ui/Button";
import { railLines } from "@/lib/bart-static";

import styles from "./not-found.module.css";

export const metadata: Metadata = {
  title: "404 — Page not found",
  robots: { index: false, follow: false },
};

export default function NotFound() {
  return (
    <AppShell>
      <div className={`container ${styles.wrap}`}>
        <section className={styles.card} aria-labelledby="not-found-heading">
          <div className={styles.lineBars} aria-hidden="true">
            {railLines.map((line) => (
              <span
                key={line.id}
                className={styles.lineBar}
                style={{ backgroundColor: getLineCssColor(line.id, line.color) }}
              />
            ))}
          </div>

          <div className={styles.copyStack}>
            <p className={`type-numeric-xl ${styles.code}`}>404</p>
            <h1 id="not-found-heading" className="type-title">
              {ERROR_COPY.notFound}
            </h1>
            <p className={`type-body ${styles.subtitle}`}>
              The link may be outdated or the address is misspelled.
            </p>
          </div>

          <div className={styles.actions}>
            <ButtonLink href="/" variant="primary" mobileLarge>
              Go home
            </ButtonLink>
            <ButtonLink href="/departures" variant="secondary" mobileLarge>
              Departures
            </ButtonLink>
          </div>

          <div className={styles.quickLinks}>
            <Link href="/plan" className="type-small-strong hairline-link">
              Plan a trip
            </Link>
            <Link href="/map" className="type-small-strong hairline-link">
              Live map
            </Link>
          </div>
        </section>
      </div>
    </AppShell>
  );
}
