import shapesJson from "../generated/shapes.json";
import type { Shapes } from "./schemas";

export type { Shapes } from "./schemas";

export const shapes = shapesJson as unknown as Shapes;
