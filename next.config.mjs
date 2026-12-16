/** The app is served at vernacularltd.com/creators (the main site forwards that path here). */
const basePath = "/creators";
const site = "https://www.vernacularltd.com";

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  basePath,
  env: { NEXT_PUBLIC_BASE_PATH: basePath },
  async redirects() {
    return [
      // Old links to vernacular-creators.vercel.app go to the new address. Not /api: vercel.json keeps the
      // old API addresses working for sheets and the hourly Supabase job set up before the move.
      { source: "/", destination: `${site}${basePath}`, basePath: false, permanent: true },
      {
        source: "/:path((?!creators(?:/|$)|api/|_next/).*)",
        destination: `${site}${basePath}/:path`,
        basePath: false,
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
