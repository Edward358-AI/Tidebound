import type { AddressInfo } from "node:net";

import { describe, expect, it } from "vitest";

import { createApp } from "./app";
import { buildHealthPayload } from "./health";

describe("buildHealthPayload", () => {
  it("reports ok with a stable shape", () => {
    const payload = buildHealthPayload(new Date("2026-08-01T12:00:00Z"));
    expect(payload).toEqual({
      status: "ok",
      service: "tidebound-backend",
      dataVersion: expect.any(String),
      time: "2026-08-01T12:00:00.000Z",
    });
  });
});

describe("GET /health", () => {
  it("responds 200 with the health payload", async () => {
    const server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string };
      expect(body.status).toBe("ok");
    } finally {
      server.close();
    }
  });
});

describe("HTTP compression and CORS headers", () => {
  it("gzips JSON responses larger than 1 KB when Accept-Encoding includes gzip", async () => {
    const server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/v1/stations`, {
        headers: { "accept-encoding": "gzip" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBe("gzip");
      const body = (await res.json()) as { stations: unknown[] };
      expect(body.stations.length).toBeGreaterThan(0);
    } finally {
      server.close();
    }
  });

  it("sets CORS max-age=86400 on preflight and exposes Age, Date, and ETag headers", async () => {
    const server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const preflight = await fetch(`http://127.0.0.1:${port}/v1/overlay`, {
        method: "OPTIONS",
        headers: {
          origin: "https://tidebound.org",
          "access-control-request-method": "GET",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-max-age")).toBe("86400");

      const res = await fetch(`http://127.0.0.1:${port}/v1/overlay`, {
        headers: { origin: "https://tidebound.org" },
      });
      expect(res.status).toBe(200);
      const exposed = (res.headers.get("access-control-expose-headers") ?? "")
        .split(",")
        .map((h) => h.trim().toLowerCase());
      expect(exposed).toEqual(expect.arrayContaining(["age", "date", "etag"]));
    } finally {
      server.close();
    }
  });
});
