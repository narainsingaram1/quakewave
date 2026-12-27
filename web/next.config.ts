import type { NextConfig } from "next";

// The dashboard is a static export. The gateway serves it next to the API, and
// the public site serves the same files from plain storage.
const config: NextConfig = {
  output: "export",
  reactStrictMode: true,
  images: { unoptimized: true },
  devIndicators: false,
};

export default config;
