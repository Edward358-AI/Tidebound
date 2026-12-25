/**
 * Asks BART's permalink which schedule file is current, without downloading it, and compares it
 * with the checked-in data. Run daily by .github/workflows/refresh-schedule.yml (T-28).
 *
 *   pnpm --filter @tidebound/bart-data check-schedule
 *
 * Contacts BART, so outside that workflow ask the maintainer first (AGENTS.md rule 1).
 */
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { metaSchema } from "../schemas";
import { GTFS_URL, scheduleStatus } from "./schedule-status";

async function main(): Promise<void> {
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const meta = metaSchema.parse(
    JSON.parse(readFileSync(join(packageRoot, "generated", "meta.json"), "utf8")),
  );

  const response = await fetch(GTFS_URL, { redirect: "manual" });
  await response.body?.cancel();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" })
    .format(new Date())
    .replaceAll("-", "");

  const status = scheduleStatus({
    currentFile: meta.sourceFile,
    location: response.headers.get("location"),
    calendarEndDate: meta.calendarEndDate,
    today,
  });

  console.log(`Checked in: ${meta.sourceFile} (service ends ${meta.calendarEndDate})`);
  console.log(`BART's link: ${status.latestFile} (HTTP ${response.status})`);
  console.log(
    status.changed
      ? "New schedule file."
      : status.upcomingStartDate
        ? `New schedule ${status.latestFile} starts ${status.upcomingStartDate}; waiting until then (current schedule covers through ${meta.calendarEndDate}).`
        : `No change. ${status.daysLeft} days left.`,
  );

  const outputFile = process.env["GITHUB_OUTPUT"];
  if (outputFile) {
    appendFileSync(outputFile, `changed=${status.changed}\nlatest_file=${status.latestFile}\n`);
  }
  if (status.expiring) {
    console.error(
      `Our schedule ends in ${status.daysLeft} days and BART hasn't posted a newer file.`,
    );
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
