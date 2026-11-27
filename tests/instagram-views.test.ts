import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { fillInstagramReelViews, reelsMissingViews } from "@/lib/server/instagram-views";
import type { FetchedCreator } from "@/lib/server/fetched";

const reel = (code: string, views: number | null) => ({
  platformPostId: code,
  type: "reel" as const,
  postedAt: "2026-11-20T10:00:00Z",
  likes: 100,
  comments: 5,
  views,
  url: `https://www.instagram.com/reel/${code}/`,
  caption: "",
});
const creator = (posts: FetchedCreator["posts"]): FetchedCreator => ({
  platform: "instagram",
  platformId: "1",
  handle: "chike",
  name: "Chike",
  photoUrl: null,
  bio: "",
  followers: 100_000,
  mediaCount: 10,
  accountType: "professional",
  country: null,
  posts,
});

afterEach(() => {
  delete process.env.APIFY_TOKEN;
});

describe("Instagram Reel views Instagram left out", () => {
  it("only steps in when most Reels came back without views", () => {
    expect(reelsMissingViews(creator([reel("A", null), reel("B", 10), reel("C", 20), reel("D", 30)]))).toHaveLength(0);
    expect(reelsMissingViews(creator([reel("A", null), reel("B", null), reel("C", null), reel("D", 30)]))).toHaveLength(3);
  });

  it("fills the missing views from Apify, matched by post code", async () => {
    process.env.APIFY_TOKEN = "test";
    const fetcher = vi.fn(async () =>
      Response.json([
        { shortCode: "A", videoPlayCount: 41_000 },
        { url: "https://www.instagram.com/p/B/", videoViewCount: 22_500 },
      ]),
    );
    const out = await fillInstagramReelViews(creator([reel("A", null), reel("B", null), reel("C", null)]), fetcher);
    expect(out.posts.map((p) => p.views)).toEqual([41_000, 22_500, null]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("keeps what Instagram sent if Apify fails, and costs nothing for normal accounts", async () => {
    process.env.APIFY_TOKEN = "test";
    const failing = vi.fn(async () => new Response("nope", { status: 500 }));
    const f = creator([reel("A", null), reel("B", null), reel("C", null)]);
    expect((await fillInstagramReelViews(f, failing)).posts.map((p) => p.views)).toEqual([null, null, null]);
    const normal = vi.fn();
    await fillInstagramReelViews(creator([reel("A", 1), reel("B", 2), reel("C", 3)]), normal);
    expect(normal).not.toHaveBeenCalled();
  });
});
