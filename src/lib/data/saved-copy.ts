/**
 * The light creators list and its finished scores, packed for this browser's saved copy. Kept as text in small parts:
 * the browser is slow to store and read back 100,000 separate post records, and each part can be read in its own
 * slice. A score's lists of posts are kept as positions in the creator's posts.
 */
import type { CreatorView } from "../creator-view";
import { lightPost, postsFromLight, type LightPost } from "../light-creators";
import type { Creator, Metrics, Post } from "../types";
import { inSlices, LOADING_SLICE_MS } from "./scoring";

/** Creators per part. */
const PART = 50;

type PackedMetrics = Omit<Metrics, "postsUsed" | "typicalPosts" | "viewPosts" | "setAside"> & {
  postsUsed: number[];
  typicalPosts: number[];
  viewPosts: number[];
  setAside: [number, Metrics["setAside"][number]["reason"]][];
};
type PackedView = Omit<CreatorView, "a" | "recent" | "best"> & {
  a: Omit<CreatorView["a"], "creator" | "metrics"> & { metrics: PackedMetrics };
  recent: number[];
  best: number[];
};
interface Packed {
  c: Omit<Creator, "posts">;
  p: LightPost[];
  v: PackedView | null;
}

function pack(creator: Creator, view: CreatorView | undefined): Packed {
  const { posts, ...c } = creator;
  let v: PackedView | null = null;
  if (view && view.a.creator === creator) {
    const at = new Map(posts.map((p, i) => [p, i]));
    const where = (list: Post[]) => list.map((p) => at.get(p)!);
    const { metrics: m, reach, flags, score } = view.a;
    v = {
      ...view,
      a: {
        reach,
        flags,
        score,
        metrics: {
          ...m,
          postsUsed: where(m.postsUsed),
          typicalPosts: where(m.typicalPosts),
          viewPosts: where(m.viewPosts),
          setAside: m.setAside.map((s) => [at.get(s.post)!, s.reason]),
        },
      },
      recent: where(view.recent),
      best: where(view.best),
    };
  }
  return { c, p: posts.map(lightPost), v };
}

function unpack({ c, p, v }: Packed): { creator: Creator; view: CreatorView | null } {
  const posts = postsFromLight(c.id, p);
  const creator: Creator = { ...c, posts };
  if (!v) return { creator, view: null };
  const back = (list: number[]) => list.map((i) => posts[i]);
  const m = v.a.metrics;
  const metrics: Metrics = {
    ...m,
    postsUsed: back(m.postsUsed),
    typicalPosts: back(m.typicalPosts),
    viewPosts: back(m.viewPosts),
    setAside: m.setAside.map(([i, reason]) => ({ post: posts[i], reason })),
  };
  return { creator, view: { ...v, a: { ...v.a, creator, metrics }, recent: back(v.recent), best: back(v.best) } };
}

/** Creators must be light; a view is kept only when it was made from that very creator. */
export async function packCreators(creators: Creator[], viewOf: (c: Creator) => CreatorView | undefined): Promise<string[]> {
  const parts: string[] = [];
  const groups = Array.from({ length: Math.ceil(creators.length / PART) }, (_, i) => creators.slice(i * PART, (i + 1) * PART));
  await inSlices(groups, (g) => void parts.push(JSON.stringify(g.map((c) => pack(c, viewOf(c))))));
  return parts;
}

export async function unpackCreators(parts: string[]): Promise<{ creators: Creator[]; views: CreatorView[] }> {
  const creators: Creator[] = [];
  const views: CreatorView[] = [];
  await inSlices(parts, (text) => {
    for (const x of JSON.parse(text) as Packed[]) {
      const { creator, view } = unpack(x);
      creators.push(creator);
      if (view) views.push(view);
    }
  }, LOADING_SLICE_MS);
  return { creators, views };
}
