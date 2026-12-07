"use client";

import { motion } from "motion/react";
import { useId } from "react";

import { useHydratedReducedMotion } from "@/lib/motion";

import styles from "./Controls.module.css";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  options: readonly SegmentedOption<T>[];
  value: T | null;
  onChange: (value: T) => void;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  disabled = false,
  className = "",
}: SegmentedControlProps<T>) {
  const layoutGroupId = useId();
  const reduced = useHydratedReducedMotion();

  return (
    <div className={`${styles.segmentedTrack} ${className}`} role="tablist" aria-label={ariaLabel}>
      {options.map((option) => {
        const active = value !== null && option.value === value;
        const optionDisabled = disabled || Boolean(option.disabled);
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={optionDisabled}
            onClick={() => {
              if (!optionDisabled && !active) onChange(option.value);
            }}
            className={`${styles.segmentOption} ${active ? styles.segmentOptionActive : ""}`}
          >
            {active && (
              <motion.span
                layoutId={reduced ? undefined : `segment-pill-${layoutGroupId}`}
                layoutDependency={value}
                className={styles.segmentPill}
                transition={reduced ? { duration: 0 } : { duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
              />
            )}
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
