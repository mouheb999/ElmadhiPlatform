import type { NextConfig } from "next";
import { withSerwist } from "@serwist/turbopack";

const isDev = process.env.NODE_ENV === "development";

/**
 * Besides the Meta Pixel (see the CSP below), Supabase is the only third-party
 * origin the browser would talk to directly — and today it doesn't:
 * `src/lib/supabase/client.ts` is imported by nothing, every read and write
 * goes through a Server Function. It is listed anyway so
 * that the first browser-side query doesn't fail in production with a CSP
 * error nobody expects.
 */
const supabaseOrigin = (() => {
  try {
    return new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).origin;
  } catch {
    // Unset at build time (e.g. a bare CI checkout) — fall back to the
    // project-agnostic host rather than emitting a broken directive.
    return "https://*.supabase.co";
  }
})();

/**
 * Meta's pixel. Always allowed, not gated on NEXT_PUBLIC_META_PIXEL_ID: this
 * file's headers are fixed at `next build`, and a gate here meant a deployment
 * built before the variable existed kept a policy that refused the pixel even
 * after the variable was set. With no pixel id the loader requests nothing, so
 * the open origins cost nothing.
 *
 * connect.facebook.net serves fbevents.js; www.facebook.com receives events
 * as image beacons, fetches, and — for some browsers and consent modes — a
 * hidden iframe and a form POST, hence frame-src and form-action as well.
 */
const metaScript = " https://connect.facebook.net";
const metaConnect = " https://connect.facebook.net https://www.facebook.com";
const metaImg = " https://www.facebook.com";
const metaFrame = " https://www.facebook.com";
const metaForm = " https://www.facebook.com";

/**
 * Content Security Policy.
 *
 * `script-src` carries 'unsafe-inline', which is the honest state of this
 * policy: Next injects inline bootstrap scripts, and the strict alternative
 * (per-request nonces via proxy.ts) means threading a nonce through
 * `updateSession` — the auth-critical path — and widening the proxy matcher to
 * routes that currently, deliberately, skip it. That is a change to make with
 * time to test it, not the week of a launch.
 *
 * What this policy does buy today is everything that is not script-src:
 * frame-ancestors stops the app being framed, base-uri stops a <base> tag
 * rewriting every relative URL, form-action stops a form being pointed at
 * another origin, object-src kills plugin embeds, and the allow-lists mean a
 * script or image from an unexpected host is refused. The XSS surface it does
 * not cover is small by construction here: React escapes by default, there is
 * no dangerouslySetInnerHTML anywhere in src/, and react-markdown renders no
 * raw HTML without rehype-raw, which is not installed.
 *
 * TODO: nonce-based script-src, per
 * node_modules/next/dist/docs/01-app/02-guides/content-security-policy.md.
 * Every (app) route is already force-dynamic, so the dynamic-rendering
 * requirement that approach imposes is already met.
 */
const csp = [
  "default-src 'self'",
  // 'unsafe-eval' in dev only: React uses eval to rebuild server error stacks.
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}${metaScript}`,
  // Inline style attributes are how framer-motion animates. A nonce here would
  // be ignored by the browser anyway once 'unsafe-inline' is present.
  "style-src 'self' 'unsafe-inline'",
  // data: — camera captures are canvas data URLs; i.ytimg.com — video
  // thumbnails; Supabase — admin-uploaded exercise and food images.
  `img-src 'self' data: blob: https://i.ytimg.com ${supabaseOrigin}${metaImg}`,
  "media-src 'self' blob:",
  // next/font self-hosts Cairo and Tajawal, so no Google Fonts origin here.
  "font-src 'self'",
  `connect-src 'self' ${supabaseOrigin} ${supabaseOrigin.replace("https://", "wss://")}${metaConnect}${
    isDev ? " ws://localhost:* http://localhost:*" : ""
  }`,
  // The exercise demo modal embeds YouTube's no-cookie player.
  `frame-src https://www.youtube-nocookie.com${metaFrame}`,
  // The service worker. Workers fall back to script-src when worker-src is
  // absent, so this was already permitted — stated explicitly because relying
  // on a fallback to allow something load-bearing is how it gets broken by a
  // later, stricter script-src.
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  `form-action 'self'${metaForm}`,
  "frame-ancestors 'none'",
  // Omitted in dev: it would rewrite http://localhost subresources to https.
  ...(isDev ? [] : ["upgrade-insecure-requests"]),
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  // Legacy companion to frame-ancestors, for browsers predating CSP level 2.
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // camera=(self) is load-bearing: the meal photo flow calls getUserMedia.
  // Everything the app never asks for is denied outright.
  {
    key: "Permissions-Policy",
    value: "camera=(self), microphone=(), geolocation=(), payment=(), usb=()",
  },
  // Two years, subdomains included. Deliberately no `preload` — that is a
  // one-way door owned by the browser vendors, not something to opt into
  // before the production domain has settled.
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains",
  },
];

// Derive the PostHog assets host from the ingestion host env var so the
// reverse proxy destinations stay in sync without duplicating the origin.
// Unset falls back to the US cloud host: an empty host would rewrite
// /ingest/:path* back onto the app itself, and every event POST would fail.
const posthogHost = process.env.NEXT_PUBLIC_POSTHOG_HOST || "https://us.i.posthog.com";
const posthogAssetsHost = posthogHost
  .replace("//us.i.", "//us-assets.i.")
  .replace("//eu.i.", "//eu-assets.i.");

// The token is inlined at `next build`, so a build without it ships a client
// that never starts PostHog. Say so in the build log, where a deploy is checked.
if (!process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN) {
  console.warn(
    "NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN is not set: this build sends no analytics or error tracking to PostHog.",
  );
}

const nextConfig: NextConfig = {
  // Nothing is gained by announcing the framework and version to a scanner.
  poweredByHeader: false,

  // React's <ViewTransition>, so moving between screens animates instead of
  // cutting: tabs crossfade, drilling in slides. See RouteTransition and the
  // ::view-transition rules in globals.css. Browsers without the View
  // Transitions API simply navigate as before.
  experimental: {
    viewTransition: true,
  },

  // PostHog reverse proxy — routes /ingest/* through the server so the
  // browser never connects to PostHog directly (avoids ad-blocker drops).
  async rewrites() {
    return [
      {
        source: "/ingest/static/:path*",
        destination: `${posthogAssetsHost}/static/:path*`,
      },
      {
        source: "/ingest/array/:path*",
        destination: `${posthogAssetsHost}/array/:path*`,
      },
      {
        source: "/ingest/:path*",
        destination: `${posthogHost}/:path*`,
      },
    ];
  },

  // Required to support PostHog trailing-slash API requests through the proxy.
  skipTrailingSlashRedirect: true,

  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      {
        // The service worker must never be served from a cache.
        //
        // A stale worker is the one bug in this area that cannot fix itself:
        // the browser re-fetches the script to decide whether a new version
        // exists, so if that fetch is answered from a cache, the check can
        // never notice the deploy and the user is pinned to an old build
        // indefinitely. The byte-for-byte comparison that triggers an update
        // only works on a response that actually came from the server.
        source: "/serwist/:path*",
        headers: [
          { key: "Cache-Control", value: "no-store, no-cache, must-revalidate" },
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
        ],
      },
    ];
  },
};

/**
 * `withSerwist` is the Turbopack-native integration (@serwist/turbopack), not
 * the webpack one (@serwist/next). The webpack package injects a webpack
 * config, which on Next 16 — where Turbopack is the default bundler — means
 * building with `next build --webpack` and giving up Turbopack for the whole
 * app. This one needs no bundler switch.
 */
export default withSerwist(nextConfig);
