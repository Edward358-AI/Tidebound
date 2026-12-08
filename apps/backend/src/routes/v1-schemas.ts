import { toServiceClock, type ServiceClock } from "@tidebound/bart-math";
import type { Response } from "express";
import { z } from "zod";

import { pushSubscriptionSchema } from "../push/push-service";

export const paddingSchema = z
  .object({
    minMinutes: z.number().nonnegative(),
    maxMinutes: z.number().positive(),
  })
  .refine((p) => p.minMinutes <= p.maxMinutes, {
    message: "minMinutes must be <= maxMinutes",
  });

export const stationsQuerySchema = z.object({
  transferOnly: z.enum(["true", "false"]).optional(),
});

export const fareQuerySchema = z.object({
  orig: z.string().min(1),
  dest: z.string().min(1),
  category: z.string().min(1).optional(),
});

export const tripBodySchema = z.object({
  origin: z.string().min(1),
  destination: z.string().min(1),
  mode: z.enum(["departAt", "arriveBy"]).optional(),
  serviceDate: z
    .string()
    .regex(/^\d{8}$/)
    .optional(),
  timeSec: z.number().int().nonnegative().optional(),
  timestamp: z.union([z.string(), z.number()]).optional(),
  maxTransfers: z.number().int().min(0).max(5).optional(),
  maxResults: z.number().int().min(1).max(10).optional(),
  searchWindowSec: z
    .number()
    .int()
    .positive()
    .max(24 * 3600)
    .optional(),
  fareCategory: z.string().min(1).optional(),
  includeBus: z.boolean().optional(),
  avoidElevatorOutages: z.boolean().optional(),
});

export const trainsQuerySchema = z.object({
  lineId: z.string().min(1).optional(),
  includeBus: z.enum(["true", "false"]).optional(),
});

export const alertsQuerySchema = z.object({
  lineId: z.string().min(1).optional(),
  stationId: z.string().min(1).optional(),
  source: z.enum(["gtfs-rt", "elevator"]).optional(),
});

export const syncCheckQuerySchema = z.object({
  origin: z.string().min(1),
  destination: z.string().min(1).optional(),
  nexusHint: z.string().min(1).optional(),
  serviceDate: z
    .string()
    .regex(/^\d{8}$/)
    .optional(),
  timeSec: z.coerce.number().int().nonnegative().optional(),
  code: z.string().min(1).optional(),
});

export const syncPrioritySchema = z.enum(["meet-asap", "fastest"]);

export const createSyncSchema = z.object({
  origin: z.string().min(1),
  label: z.string().trim().min(1).max(60).optional(),
  earliestDepartureSec: z.number().int().nonnegative().optional(),
  destination: z.string().min(1).optional(),
  nexusHint: z.string().min(1).optional(),
  priority: syncPrioritySchema.optional(),
  padding: paddingSchema.optional(),
});

export const joinSyncSchema = z.object({
  origin: z.string().min(1),
  label: z.string().trim().min(1).max(60).optional(),
  earliestDepartureSec: z.number().int().nonnegative().optional(),
});

export const patchSyncSchema = z
  .object({
    destination: z.union([z.string().min(1), z.null()]).optional(),
    nexusHint: z.union([z.string().min(1), z.null()]).optional(),
    priority: syncPrioritySchema.optional(),
    padding: paddingSchema.optional(),
    isLocked: z.boolean().optional(),
  })
  .refine(
    (d) =>
      d.destination !== undefined ||
      d.nexusHint !== undefined ||
      d.priority !== undefined ||
      d.padding !== undefined ||
      d.isLocked !== undefined,
    { message: "At least one room setting field is required" },
  );

export const transferHostSchema = z.object({
  nextHostRiderId: z.string().trim().min(1),
});

export const carPositionSchema = z.union([
  z.object({
    mode: z.literal("zone"),
    value: z.enum(["front", "middle", "back"]),
  }),
  z
    .object({
      mode: z.literal("car"),
      car: z.number().int().min(1).max(12),
      totalCars: z.number().int().min(1).max(12),
    })
    .refine((d) => d.car <= d.totalCars, {
      message: "car must not exceed totalCars",
    }),
]);

export const patchRiderSchema = z
  .object({
    origin: z.string().min(1).optional(),
    label: z.string().trim().min(1).max(60).optional(),
    earliestDepartureSec: z
      .union([z.number().int().nonnegative().max(172800), z.null()])
      .optional(),
    readyMode: z.enum(["ON_TIME", "CATCH_NEXT"]).optional(),
    carPosition: z.union([carPositionSchema, z.null()]).optional(),
  })
  .refine(
    (d) =>
      d.origin !== undefined ||
      d.label !== undefined ||
      d.earliestDepartureSec !== undefined ||
      d.readyMode !== undefined ||
      d.carPosition !== undefined,
    { message: "At least one rider field is required" },
  );

export const createRequestSchema = z.object({
  destination: z.union([z.string().min(1), z.null()]),
});

export const resolveRequestSchema = z.object({
  decision: z.enum(["APPROVE", "DECLINE"]),
});

export const planSyncBodySchema = z
  .object({
    destination: z.string().min(1).optional(),
    nexusHint: z.string().min(1).optional(),
    priority: syncPrioritySchema.optional(),
    padding: paddingSchema.optional(),
    serviceDate: z
      .string()
      .regex(/^\d{8}$/)
      .optional(),
    timeSec: z.number().int().nonnegative().optional(),
    maxTransfersPerRider: z.number().int().min(0).max(4).optional(),
    searchWindowSec: z
      .number()
      .int()
      .positive()
      .max(12 * 3600)
      .optional(),
    fareCategory: z.string().min(1).optional(),
    includeBus: z.boolean().optional(),
  })
  .optional();

export const progressBodySchema = z.object({
  action: z.enum([
    "BOARDED",
    "MISSED",
    "UNDO_BOARDED",
    "OVERRIDE_TRAIN",
    "UNDO_OVERRIDE",
    "MADE_IT",
    "SWITCH_TO_STANDBY",
    "ARRIVED",
    "MISSED_STOP",
    "UNDO_TRANSFER",
  ]),
  tripId: z.string().min(1).optional(),
  carPosition: z.union([carPositionSchema, z.null()]).optional(),
});

export const pushAlarmKindSchema = z.enum(["arrival", "boarding"]);
export const pushAlarmReturnPathSchema = z.enum(["map", "trip"]);

export const pushAlarmBodySchema = z
  .object({
    subscription: pushSubscriptionSchema,
    tripId: z.string().trim().min(1).max(128),
    stationId: z.string().trim().min(1).max(16),
    kind: pushAlarmKindSchema.default("arrival"),
    leadMinutes: z.union([z.literal(1), z.literal(2), z.literal(5), z.literal(10)]),
    platformCode: z.string().trim().min(1).max(16).optional(),
    returnPath: pushAlarmReturnPathSchema.optional(),
    lineId: z.string().trim().min(1).max(32).optional(),
    headsign: z.string().trim().min(1).max(120).optional(),
    serviceDate: z
      .string()
      .regex(/^\d{8}$/)
      .optional(),
    arrivalSec: z.number().int().nonnegative().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.kind === "boarding" && data.leadMinutes !== 10) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["leadMinutes"],
        message: 'leadMinutes must be 10 when kind is "boarding"',
      });
    }
    if (data.kind === "arrival" && data.leadMinutes === 10) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["leadMinutes"],
        message: 'leadMinutes must be 1, 2, or 5 when kind is "arrival"',
      });
    }
  });

export const pushAlarmDeleteBodySchema = z.object({
  endpoint: z.string().trim().min(1).max(2048),
  tripId: z.string().trim().min(1).max(128),
  kind: pushAlarmKindSchema.optional(),
});

export const pushSyncBodySchema = z.object({
  subscription: pushSubscriptionSchema,
  riderId: z.string().trim().min(1).max(64).optional(),
  syncCategories: z
    .object({
      critical: z.boolean(),
      updates: z.boolean(),
      boarding: z.boolean().optional(),
      transfer: z.boolean().optional(),
    })
    .optional(),
});

export const pushSyncDeleteBodySchema = z.object({
  endpoint: z.string().trim().min(1).max(2048),
});

export const pushTestBodySchema = z.object({
  subscription: pushSubscriptionSchema,
});

export function sendValidationError(res: Response, error: z.ZodError): void {
  res.status(400).json({
    error: "Validation error",
    details: error.flatten(),
  });
}

export function resolveClockInput(
  nowMs: number,
  serviceDate?: string,
  timeSec?: number,
  timestamp?: string | number,
): ServiceClock {
  if (serviceDate !== undefined && timeSec !== undefined) {
    return { serviceDate, timeSec };
  }
  if (timestamp !== undefined) {
    const dt = new Date(timestamp);
    if (Number.isNaN(dt.getTime())) {
      throw new Error(`Invalid timestamp "${String(timestamp)}"`);
    }
    return toServiceClock(dt);
  }
  const base = toServiceClock(new Date(nowMs));
  return {
    serviceDate: serviceDate ?? base.serviceDate,
    timeSec: timeSec ?? base.timeSec,
  };
}
