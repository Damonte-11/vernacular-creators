import { expect, it } from "vitest";
import { analyzeCreator } from "@/lib/analyze";
import { creatorView, viewsOf } from "@/lib/creator-view";
import { DEFAULT_SETTINGS } from "@/lib/data/demo-store";
import { packCreators, unpackCreators } from "@/lib/data/saved-copy";
import { analysesFor, finishedView, NOW, scoreAhead, startFromSaved } from "@/lib/data/scoring";
import { lightPost, postsFromLight } from "@/lib/light-creators";
import type { CampaignResult, Creator } from "@/lib/types";
import { sampleCreators } from "@/sample-data/creators";

const NONE: CampaignResult[] = [];
const light = (): Creator[] => sampleCreators().map((c) => ({ ...c, posts: postsFromLight(c.id, c.posts.map(lightPost)) }));
const results = (id: string, reach: number) => [{ id: "r", creatorId: id, postUrl: null, reach, impressions: null, views: null, loggedBy: "", loggedAt: "2026-01-01" }] as unknown as CampaignResult[];

it("scoring ahead gives exactly the scores of scoring on the spot", async () => {
  const creators = light();
  for (const r of [[], results(creators[0].id, 5000)]) {
    await scoreAhead(creators, DEFAULT_SETTINGS, r);
    const ahead = analysesFor(creators, DEFAULT_SETTINGS, r);
    expect(ahead).toEqual(creators.map((c) => analyzeCreator(c, DEFAULT_SETTINGS, NOW, r, creators)));
    expect(viewsOf(ahead, NOW)).toEqual(ahead.map((a) => creatorView(a, NOW)));
  }
});

it("the saved copy gives back the same creators and scores, pointing at their own posts", async () => {
  const creators = light();
  await scoreAhead(creators, DEFAULT_SETTINGS, NONE);
  const views = viewsOf(analysesFor(creators, DEFAULT_SETTINGS, NONE), NOW);
  expect(views.some((v) => v.a.metrics.setAside.length > 0)).toBe(true);
  const back = await unpackCreators(await packCreators(creators, finishedView));
  expect(back.creators).toEqual(creators);
  expect(back.views).toEqual(views);
  back.views.forEach((v, i) => {
    expect(v.a.creator).toBe(back.creators[i]);
    v.recent.forEach((p) => expect(v.a.creator.posts).toContain(p));
  });

  startFromSaved(back.creators, DEFAULT_SETTINGS, NONE, back.views);
  expect(analysesFor(back.creators, DEFAULT_SETTINGS, NONE)[0]).toBe(back.views[0].a);
  await scoreAhead(back.creators, DEFAULT_SETTINGS, NONE); // measured again against today
  expect(analysesFor(back.creators, DEFAULT_SETTINGS, NONE)[0]).not.toBe(back.views[0].a);
});

it("scores worked out for old settings are dropped when the team changes them meanwhile", async () => {
  const creators = light();
  const strict = { ...DEFAULT_SETTINGS, recentPostCount: 5 };
  const running = scoreAhead(creators, { ...DEFAULT_SETTINGS }, NONE);
  const now = analysesFor(creators, strict, NONE);
  await running;
  expect(analysesFor(creators, strict, NONE)).toEqual(now);
});
