import "server-only";
/**
 * Some Instagram accounts get their Reels back from the official API without a view count (e.g. when the
 * creator hides view counts), even though the views show on their page. For those, the Reels' views are read
 * through Apify's Instagram scraper instead: a few cents, and only when most of a creator's Reels came back
 * without views, so a normal account never costs anything.
 */
import { instagramShortcode } from "../post-links";
import type { FetchedCreator, Fetcher } from "./fetched";
import { mapApifyError, withApify } from "./tiktok";

interface ApifyIgPost {
  url?: string;
  inputUrl?: string;
  shortCode?: string;
  videoPlayCount?: number;
  videoViewCount?: number;
  error?: string;
}

/** Reels without views, when that's most of them (not a one-off gap). */
export function reelsMissingViews(f: Pick<FetchedCreator, "platform" | "posts">): FetchedCreator["posts"] {
  if (f.platform !== "instagram") return [];
  const reels = f.posts.filter((p) => p.type === "reel" && p.url);
  const missing = reels.filter((p) => p.views === null);
  return missing.length >= 3 && missing.length >= reels.length * 0.6 ? missing.slice(0, 30) : [];
}

/** Fills in Reel views Instagram left out; leaves everything as it was if Apify can't help. */
export async function fillInstagramReelViews(f: FetchedCreator, fetcher: Fetcher = fetch): Promise<FetchedCreator> {
  const missing = reelsMissingViews(f);
  if (!missing.length || !process.env.APIFY_TOKEN) return f;
  try {
    const items = await withApify(async (token) => {
      const run = new URL("https://api.apify.com/v2/acts/apify~instagram-scraper/run-sync-get-dataset-items");
      run.searchParams.set("timeout", "120");
      run.searchParams.set("maxTotalChargeUsd", "0.25");
      run.searchParams.set("maxItems", String(missing.length + 5));
      const res = await fetcher(run, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ directUrls: missing.map((p) => p.url), resultsType: "posts", resultsLimit: 1, addParentData: false }),
        cache: "no-store",
      });
      const body = (await res.json().catch(() => null)) as ApifyIgPost[] | { error?: { type?: string; message?: string } } | null;
      if (!res.ok || !Array.isArray(body)) throw mapApifyError(res.status, body && !Array.isArray(body) ? body.error : undefined);
      return body;
    });
    const views = new Map<string, number>();
    for (const it of items) {
      const code = it.shortCode ?? instagramShortcode(it.url ?? it.inputUrl ?? "");
      const v = it.videoPlayCount ?? it.videoViewCount;
      if (code && typeof v === "number" && v >= 0) views.set(code, v);
    }
    if (!views.size) return f;
    return {
      ...f,
      posts: f.posts.map((p) => {
        if (p.views !== null || p.type !== "reel") return p;
        const v = views.get(instagramShortcode(p.url) ?? "");
        return v === undefined ? p : { ...p, views: v };
      }),
    };
  } catch (e) {
    console.warn("Instagram Reel views from Apify failed", e instanceof Error ? e.message : e);
    return f;
  }
}
