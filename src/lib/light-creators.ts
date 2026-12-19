/**
 * The light creators list: every creator with only the numbers their score needs from each post, so the app opens
 * without downloading captions, links and cover images for over 100,000 posts. The full posts are loaded for the
 * creators on screen (see loadPosts in the live store) and swapped in.
 */
import { creatorFromRow, type CreatorRow, type SnapshotRow } from "./supabase/mappers";
import type { Creator, Post } from "./types";

/** [type, posted at (seconds), likes, comments, views, length in seconds, set aside (0 or 1)] */
export type LightPost = [Post["type"], number, number | null, number, number | null, number | null, number];
/** One creator as the database's creators_light function returns it. */
export interface LightRow {
  c: CreatorRow;
  p: LightPost[];
  s: SnapshotRow[];
}

export const creatorFromLight = (r: LightRow): Creator => ({
  ...creatorFromRow({ ...r.c, posts: [], creator_snapshots: r.s }),
  posts: postsFromLight(r.c.id, r.p),
});

export const postsFromLight = (creatorId: string, posts: LightPost[]): Post[] =>
  posts.map(([type, at, likes, comments, views, seconds, excluded], i) => ({
    id: `${creatorId}-n${i}`,
    platformPostId: "", // what marks a post as light
    type,
    postedAt: new Date(Math.round(at * 1000)).toISOString(),
    likes,
    comments,
    views,
    url: "",
    caption: "",
    excluded: excluded === 1,
    thumbnailUrl: null,
    durationSeconds: seconds,
  }));

/** Back to the short form, for the saved copy. */
export const lightPost = (p: Post): LightPost => [
  p.type,
  Date.parse(p.postedAt) / 1000,
  p.likes,
  p.comments,
  p.views,
  p.durationSeconds ?? null,
  p.excluded ? 1 : 0,
];

/** A post whose caption, link and cover haven't been loaded yet. */
export const isLightPost = (p: Pick<Post, "platformPostId">) => p.platformPostId === "";
export const isLight = (c: Pick<Creator, "posts">) => c.posts.length > 0 && isLightPost(c.posts[0]);

/** Everything about the posts that counts towards a score, in any order. */
const numbers = (c: Creator) =>
  c.posts
    .map((p) => [p.type, Math.floor(Date.parse(p.postedAt) / 1000), p.likes, p.comments, p.views, p.durationSeconds ?? null, p.excluded === true].join())
    .sort()
    .join("|");

/** The same data, field by field (a missing field counts as undefined). Stops at the first difference. */
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((x, i) => sameData(x, (b as unknown[])[i]));
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  for (const k in x) if (!sameData(x[k], y[k])) return false;
  for (const k in y) if (!(k in x) && y[k] !== undefined) return false;
  return true;
}

/**
 * Put a freshly loaded light list over what's on screen. Creators that haven't changed stay the very same object, so
 * they aren't scored again, and ones already shown with their full posts keep them while the numbers still match.
 */
export function mergeLight(current: Creator[], fresh: Creator[]): Creator[] {
  const have = new Map(current.map((c) => [c.id, c]));
  return fresh.map((f) => {
    const c = have.get(f.id);
    if (!c) return f;
    if (isLight(c) || c.posts.length === 0) return sameData(c, f) ? c : f;
    const kept = Date.parse(c.lastFetchedAt) === Date.parse(f.lastFetchedAt) && numbers(c) === numbers(f);
    if (!kept) return f;
    const withPosts = { ...f, posts: c.posts };
    return sameData(c, withPosts) ? c : withPosts;
  });
}
