import { readdirSync, readFileSync } from "fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { analyzeCreator } from "@/lib/analyze";
import { creatorView } from "@/lib/creator-view";
import { DEFAULT_SETTINGS } from "@/lib/data/demo-store";
import { CACHE_VERSION } from "@/lib/data/local-cache";
import { creatorFromLight, isLight, mergeLight, type LightRow } from "@/lib/light-creators";
import { creatorFromRow, projectFromRow, settingsFromRow, type CreatorRow, type ProjectRow } from "@/lib/supabase/mappers";
import type { Creator } from "@/lib/types";
import { sampleCreators, sampleNow } from "@/sample-data/creators";

const NOW = sampleNow();
const dir = new URL("../supabase/migrations/", import.meta.url);
const migration = (f: string) => readFileSync(new URL(f, dir), "utf8").replace(/\r\n/g, "\n");
const db = new PGlite();
let full: Creator[];
let light: Creator[];

const loadLight = async (from = 0, size = 1000, since: string | null = null) =>
  (await db.query<{ r: LightRow[] }>("select creators_light($1, $2, $3) as r", [from, size, since])).rows[0].r.map(creatorFromLight);

/** Everything the list, filters and leaderboards show, without what only the full posts have. */
function scored(c: Creator) {
  const a = analyzeCreator(c, DEFAULT_SETTINGS, NOW, [], []);
  const v = creatorView(a, NOW);
  const { score, er, views, reach, trend, postsPerWeek, lastPostDays, verdict, why, watchOut, watch, viewSeries, growth, band, email } = v;
  return { id: c.id, total: a.score, flags: a.flags, reachRange: a.reach, score, er, views, reach, trend, postsPerWeek, lastPostDays, verdict, why, watchOut, watch, viewSeries, band, email, growth: growth.length };
}

beforeAll(async () => {
  await db.exec("create role authenticated; create role anon; create role service_role");
  for (const f of readdirSync(dir).sort()) await db.exec(migration(f));
  for (const c of sampleCreators()) {
    const { rows } = await db.query<{ id: string }>(
      "insert into creators (platform, platform_id, handle, name, bio, niche, city, followers, last_fetched_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id",
      [c.platform, c.id, c.handle, c.name, c.bio, c.niche, c.city, c.followers, c.lastFetchedAt],
    );
    const id = rows[0].id;
    await db.query(
      `insert into posts (creator_id, platform_post_id, type, posted_at, likes, comments, views, url, caption, duration_seconds, excluded)
       select $1, 'p' || n, p ->> 'type', (p ->> 'postedAt')::timestamptz, (p ->> 'likes')::int, (p ->> 'comments')::int, (p ->> 'views')::bigint,
         'https://x/' || n, 'Caption with @brand', (p ->> 'durationSeconds')::int, n = 3
       from jsonb_array_elements($2::jsonb) with ordinality t(p, n)`,
      [id, JSON.stringify(c.posts)],
    );
    for (const s of c.snapshots) await db.query("insert into creator_snapshots (creator_id, followers, captured_at) values ($1,$2,$3)", [id, s.followers, s.capturedAt]);
  }
  const rows = await db.query<{ r: CreatorRow }>(
    `select to_jsonb(c) || jsonb_build_object(
       'posts', (select jsonb_agg(p) from posts p where p.creator_id = c.id),
       'creator_snapshots', (select jsonb_agg(s) from creator_snapshots s where s.creator_id = c.id)) as r
     from creators c order by c.id`,
  );
  full = rows.rows.map((x) => creatorFromRow(x.r));
  light = await loadLight();
}, 120_000);

describe("light creators list", () => {
  it("scores every creator exactly as the full posts do", () => {
    expect(light.length).toBe(sampleCreators().length);
    expect(light.every(isLight)).toBe(true);
    expect(full.some(isLight)).toBe(false);
    expect(light.map(scored)).toEqual(full.map(scored));
  });

  it("is a fraction of the size, and its built-in check finds no differences", async () => {
    const check = migration("0023_light_creators.sql").split("-- Check:")[1].replace(/^.*\n/, "");
    const { rows } = await db.query<{ creators: number; posts: number; differences: number }>(check);
    expect(Number(rows[0].creators)).toBe(full.length);
    expect(Number(rows[0].differences)).toBe(0);
  });

  it("pages without gaps or repeats, and can ask only for what changed", async () => {
    const pages = [...(await loadLight(0, 7)), ...(await loadLight(7, 1000))];
    expect(pages.map((c) => c.id)).toEqual(light.map((c) => c.id));
    expect(await loadLight(0, 10, "2999-01-01T00:00:00Z")).toEqual([]);
    const later = await db.query<{ t: string }>("select now()::text as t");
    await db.query("update creators set last_fetched_at = now() + interval '1 hour' where id = $1", [light[0].id]);
    expect((await loadLight(0, 10, later.rows[0].t)).map((c) => c.id)).toEqual([light[0].id]);
    await db.query("update creators set last_fetched_at = $2 where id = $1", [light[0].id, light[0].lastFetchedAt]);
  });

  it("can only be read by the team", async () => {
    const { rows } = await db.query<{ anon: boolean; team: boolean }>(
      `select has_function_privilege('anon', 'creators_light(int,int,timestamptz)', 'execute') as anon,
        has_function_privilege('authenticated', 'creators_light(int,int,timestamptz)', 'execute') as team`,
    );
    expect(rows[0]).toEqual({ anon: false, team: true });
  });

  it("keeps unchanged creators, and posts already loaded, when a fresh list arrives", async () => {
    const fresh = await loadLight();
    // Nothing changed: the same objects, so nobody is scored again.
    mergeLight(light, fresh).forEach((c, i) => expect(c).toBe(light[i]));
    // Opened already: the full posts stay.
    const withFull = [{ ...light[0], posts: full[0].posts }, ...light.slice(1)];
    expect(mergeLight(withFull, fresh)[0].posts).toBe(full[0].posts);
    // A post was set aside by a teammate, or the creator was refreshed: the new numbers win.
    const aside = [{ ...fresh[0], posts: fresh[0].posts.map((p, i) => (i === 0 ? { ...p, excluded: !p.excluded } : p)) }, ...fresh.slice(1)];
    expect(isLight(mergeLight(withFull, aside)[0])).toBe(true);
    expect(isLight(mergeLight(withFull, [{ ...fresh[0], lastFetchedAt: new Date().toISOString() }])[0])).toBe(true);
    // Removed by a teammate: gone here too. Added: here.
    expect(mergeLight(withFull, fresh.slice(1)).map((c) => c.id)).toEqual(fresh.slice(1).map((c) => c.id));
    expect(mergeLight([], fresh)).toEqual(fresh);
  });
});

/** If this fails, the shape of the saved copy changed: raise CACHE_VERSION in src/lib/data/local-cache.ts, then update this. */
it("the saved copy's shape matches its version", () => {
  const project = projectFromRow({ id: "p", brief: null, project_creators: [], project_posts: [], project_documents: [] } as unknown as ProjectRow);
  const keys = (o: object) => Object.keys(o).sort().join(" ");
  expect({ version: CACHE_VERSION, creator: keys(light[0]), post: keys(light[0].posts[0]), settings: keys(settingsFromRow(null)), project: keys(project) }).toMatchInlineSnapshot(`
    {
      "creator": "accountType audience bio city country discoveredAt discoveredVia email followers handle id isSample lastFetchedAt mediaCount name niche notes personId photoUrl platform platformId posts snapshots tags verified",
      "post": "caption comments durationSeconds excluded id likes platformPostId postedAt thumbnailUrl type url views",
      "project": "brief chorusType client commentCap createdAt creators documents endDate guarantee id name objective posts report sheetState sheetUrl startDate vertical",
      "settings": "autoLinkFromBio discovery instagramViewsShare minPostAgeHours minPostAgeHoursYoutube recentPostCount refreshIntervalHours weights",
      "version": "3",
    }
  `);
});
