import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "@/lib/data/types";
import { isLight } from "@/lib/light-creators";

/** A stand-in for the database: answers the calls the store makes and remembers them. */
const COUNT = 1203;
const id = (i: number) => `c${String(i).padStart(4, "0")}`;
const base = (i: number) => ({ id: id(i), platform: "tiktok", handle: id(i), name: id(i), bio: "", followers: i === 5 ? followers : 1000, tags: [], notes: "", last_fetched_at: "2026-12-01T00:00:00Z" });
const full = (i: number) => ({
  ...base(i),
  posts: [{ platform_post_id: "77", type: "video", posted_at: "2026-11-01T00:00:00Z", likes: 5, comments: 1, views: 100, url: "https://x/77", caption: "Hello", excluded: false }],
  creator_snapshots: [],
});
const light = (i: number) => ({ c: base(i), p: [["video", Date.UTC(2026, 10, 1) / 1000, 5, 1, 100, null, 0]], s: [] });

let followers: number;
let calls: string[];
let hasLight: boolean;
let releaseCreators: () => void;
let gate: Promise<void>;

function table(name: string) {
  let ids: string[] | null = null;
  let range: [number, number] = [0, 0];
  const answer = async () => {
    if (name === "settings") return { data: null, error: null };
    if (name !== "creators") return { data: [], error: null };
    if (ids) {
      calls.push(`full ${ids.length}`);
      return { data: ids.map((x) => full(Number(x.slice(1)))), error: null };
    }
    calls.push(`old ${range[0]}`);
    return { data: Array.from({ length: Math.max(0, Math.min(COUNT, range[1] + 1) - range[0]) }, (_, k) => full(range[0] + k)), error: null };
  };
  const q: Record<string, unknown> = {};
  for (const m of ["select", "eq", "order", "or", "maybeSingle", "update"]) q[m] = () => q;
  q.in = (_: string, list: string[]) => ((ids = list), q);
  q.range = (a: number, b: number) => ((range = [a, b]), q);
  q.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => answer().then(ok, bad);
  return q;
}

let signedIn: boolean;
let saved: unknown;
vi.mock("@/lib/data/local-cache", () => ({
  readCache: async () => structuredClone(saved) ?? null,
  writeCache: async (_: string, data: unknown) => void (saved = structuredClone(data)),
}));
vi.mock("@/lib/supabase/browser", () => ({
  supabaseBrowser: () => ({
    auth: { getSession: async () => ({ data: { session: signedIn ? { user: { id: "u" } } : null } }) },
    from: table,
    rpc: async (_: string, a: { p_from: number; p_size: number }) => {
      if (!hasLight) return { data: null, error: { code: "PGRST202", message: "not found" } };
      calls.push(`light ${a.p_from}`);
      await gate;
      return { data: Array.from({ length: Math.max(0, Math.min(COUNT - a.p_from, a.p_size)) }, (_, k) => light(a.p_from + k)), error: null };
    },
  }),
}));

async function start(): Promise<Backend> {
  vi.resetModules();
  const { liveBackend } = await import("@/lib/data/live-store");
  liveBackend.subscribe(() => undefined);
  return liveBackend;
}

beforeEach(() => {
  calls = [];
  hasLight = true;
  signedIn = false;
  saved = undefined;
  followers = 1000;
  gate = new Promise((r) => (releaseCreators = r));
});

describe("live store", () => {
  it("opens settings and projects first, then the light list, then full posts only for who's asked for", async () => {
    const s = await start();
    await vi.waitFor(() => expect(s.getSnapshot().ready).toBe(true));
    expect(s.getSnapshot().creatorsReady).toBe(false);

    // One profile can open before the list is in.
    await s.actions.loadPosts([id(7)]);
    expect(s.getSnapshot().creators.map((c) => c.id)).toEqual([id(7)]);

    releaseCreators();
    await vi.waitFor(() => expect(s.getSnapshot().creatorsReady).toBe(true));
    const list = s.getSnapshot().creators;
    expect(list.map((c) => c.id)).toEqual(Array.from({ length: COUNT }, (_, i) => id(i)));
    expect(list.filter((c) => !isLight(c)).map((c) => c.id)).toEqual([id(7)]); // what was open stays open
    expect(calls.filter((c) => c.startsWith("old"))).toEqual([]);

    // A screenful of cards asking one by one makes a single request.
    calls = [];
    await Promise.all([0, 1, 2, 7].map((i) => s.actions.loadPosts([id(i)])));
    expect(calls).toEqual(["full 3"]);
    expect(s.getSnapshot().creators[1].posts[0].caption).toBe("Hello");
    expect(s.getSnapshot().creators[3]).toBe(list[3]); // the rest are untouched

    calls = [];
    await s.actions.loadPosts([id(1)]); // already here
    expect(calls).toEqual([]);
  });

  it("opens a return visit from the saved copy with its scores, and scores again only what changed", async () => {
    signedIn = true;
    releaseCreators();
    const first = await start();
    await vi.waitFor(() => expect(saved).toBeTruthy());
    const scoring = await import("@/lib/data/scoring");
    const before = first.getSnapshot();
    const totals = scoring.analysesFor(before.creators, before.settings, before.campaignResults).map((a) => a.score.total);

    followers = 90_000; // one creator grew since
    gate = new Promise((r) => (releaseCreators = r));
    vi.resetModules();
    const analyze = await import("@/lib/analyze");
    const spy = vi.spyOn(analyze, "analyzeCreator");
    const { liveBackend: second } = await import("@/lib/data/live-store");
    second.subscribe(() => undefined);
    await vi.waitFor(() => expect(second.getSnapshot().stale).toBe(true));
    const { analysesFor } = await import("@/lib/data/scoring");
    const copy = second.getSnapshot();
    expect(analysesFor(copy.creators, copy.settings, copy.campaignResults).map((a) => a.score.total)).toEqual(totals);
    expect(spy).not.toHaveBeenCalled(); // scores came with the copy

    releaseCreators();
    await vi.waitFor(() => expect(second.getSnapshot().stale).toBe(false));
    const now = second.getSnapshot();
    expect(now.settings).toBe(copy.settings); // same data, same object: nothing to score again
    expect(now.creators.filter((c, i) => c !== copy.creators[i]).map((c) => c.id)).toEqual([id(5)]);
    spy.mockClear();
    const fresh = analysesFor(now.creators, now.settings, now.campaignResults);
    expect(fresh[5].creator.followers).toBe(90_000);
    expect(spy).not.toHaveBeenCalled(); // scored ahead, before it was shown
  });

  it("a setting changed while the data loads is kept, and scores follow it", async () => {
    signedIn = true;
    releaseCreators();
    await start();
    await vi.waitFor(() => expect(saved).toBeTruthy());
    gate = new Promise((r) => (releaseCreators = r));
    const s = await start();
    await vi.waitFor(() => expect(s.getSnapshot().stale).toBe(true));
    s.actions.updateSettings({ recentPostCount: 7 });
    releaseCreators();
    await vi.waitFor(() => expect(s.getSnapshot().stale).toBe(false));
    expect(s.getSnapshot().settings.recentPostCount).toBe(7);
  });

  it("still works before the database update is run", async () => {
    hasLight = false;
    const s = await start();
    await vi.waitFor(() => expect(s.getSnapshot().creatorsReady).toBe(true));
    expect(s.getSnapshot().creators).toHaveLength(COUNT);
    expect(s.getSnapshot().creators.some(isLight)).toBe(false);
    expect(s.getSnapshot().error).toBeNull();
  });
});
