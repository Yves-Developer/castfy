import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  reactCompiler: true,
  // The private beta is closed: the waitlist sends people to the site, where
  // the first demo is free.
  redirects: async () => [
    { source: "/:path*", destination: "https://castfy.app", permanent: false },
  ],
  images: {
    remotePatterns: [
      {
        hostname: "images.unsplash.com",
        pathname: "/photo-1740516367177-ae20098c8786",
      },
    ],
  },
};

export default nextConfig;
