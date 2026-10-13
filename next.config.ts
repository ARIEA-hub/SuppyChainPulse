import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // A stray package-lock.json higher up the tree (e.g. in the home directory) makes Next infer the wrong
  // workspace root. Next commands always run from the project root, so pin it there.
  turbopack: { root: process.cwd() },
};

export default nextConfig;
