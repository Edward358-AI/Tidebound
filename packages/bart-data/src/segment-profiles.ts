import segmentProfilesJson from "../generated/segment-profiles.json";
import type { SegmentProfiles } from "./schemas";

export type { SegmentProfile, SegmentProfiles } from "./schemas";

export const segmentProfiles: SegmentProfiles = segmentProfilesJson as SegmentProfiles;
