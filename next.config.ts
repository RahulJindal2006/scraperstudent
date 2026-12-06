import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  // Loaded from node_modules at run time instead of being bundled: PGlite ships a WebAssembly
  // Postgres (local use and tests only), and ExcelJS and pg use dynamic requires.
  serverExternalPackages: ["@electric-sql/pglite", "exceljs", "pg"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
