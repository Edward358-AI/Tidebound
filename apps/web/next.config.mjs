import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "../..");

// Next blocks its dev scripts for any host but localhost, so a phone opening
// http://<this PC's IP>:3000 (pnpm dev:host), 127.0.0.1, or a Tailscale MagicDNS URL gets a
// page that never hydrates. Allow loopback, this machine's own LAN addresses, plus *.ts.net.
const lanAddresses = Object.values(os.networkInterfaces())
  .flat()
  .filter((net) => net && net.family === "IPv4" && !net.internal)
  .map((net) => net.address);

const swVersion =
  process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) ||
  process.env.NEXT_PUBLIC_SW_VERSION ||
  String(Date.now());

/** @type {import("next").NextConfig} */
const nextConfig = {
  outputFileTracingRoot: repoRoot,
  allowedDevOrigins: ["127.0.0.1", ...lanAddresses, "**.ts.net"],
  env: {
    NEXT_PUBLIC_SW_VERSION: swVersion,
  },
  turbopack: {
    root: repoRoot,
  },
  transpilePackages: ["@tidebound/bart-data", "@tidebound/bart-math", "@tidebound/bart-ui"],
  async headers() {
    return [
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
};

export default nextConfig;
