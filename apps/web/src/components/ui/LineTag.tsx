import { getLineCssColor } from "@tidebound/bart-ui";

import { lineById } from "@/lib/bart-static";

import styles from "./LineTag.module.css";

export interface LineTagProps {
  lineId: string;
  variant?: "full" | "bar" | "edge";
  className?: string;
}

export function LineTag({ lineId, variant = "full", className = "" }: LineTagProps) {
  const line = lineById.get(lineId);
  const isBus = line?.kind === "bus";
  const label = isBus ? "Bus bridge" : (line?.name ?? "Special");
  const color = line && !isBus ? getLineCssColor(line.id, line.color) : "var(--text-2)";

  if (variant === "edge") {
    return (
      <span
        className={`${styles.edge} ${isBus ? styles.edgeBus : ""} ${className}`}
        style={isBus ? undefined : { backgroundColor: color }}
        aria-label={`${label} line`}
      />
    );
  }

  if (variant === "bar") {
    return (
      <span
        className={`${styles.bar} ${isBus ? styles.barBus : ""} ${className}`}
        style={isBus ? undefined : { backgroundColor: color }}
        role="img"
        aria-label={`${label} line`}
        title={label}
      />
    );
  }

  return (
    <span className={`${styles.full} ${className}`}>
      <span
        className={`${styles.bar} ${isBus ? styles.barBus : ""}`}
        style={isBus ? undefined : { backgroundColor: color }}
        aria-hidden="true"
      />
      <span className={styles.label}>{label}</span>
    </span>
  );
}
