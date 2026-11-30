import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  ...(process.env.ULTRON_NEXT_DIST_DIR ? { distDir: process.env.ULTRON_NEXT_DIST_DIR } : {}),
  serverExternalPackages: ["playwright-core", "pdf-parse", "mammoth"],
};

export default nextConfig;
