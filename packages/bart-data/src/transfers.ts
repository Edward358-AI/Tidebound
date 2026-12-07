import transfersJson from "../generated/transfers.json";
import type { TransferRule } from "./schemas";

export type { TransferRule } from "./schemas";

export const transfers = transfersJson as TransferRule[];
