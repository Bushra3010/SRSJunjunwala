import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Served from Cloudflare Workers: images (logos) are small, so skip the image optimiser.
  images: { unoptimized: true },
};

export default nextConfig;

// Lets `next dev` read Cloudflare bindings and secrets locally.
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
initOpenNextCloudflareForDev();
