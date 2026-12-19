/**
 * Every creator's score and view, worked out once and shared by every page. Scoring thousands of creators takes the
 * browser a second or more, so a fresh list is scored in short slices before it's shown, finished scores are kept in
 * this browser's saved copy, and nobody is scored again unless something about them changed.
 */
import { analyzeCreator } from "../analyze";
import { creatorView, rememberView, viewFor, type CreatorView } from "../creator-view";
import { IS_LIVE } from "../supabase/config";
import type { CampaignResult, Creator, CreatorAnalysis, Settings } from "../types";
import { sampleNow } from "@/sample-data/creators";

/**
 * "Now" used for all calculations. The demo fixes it per day so sample data
 * stays stable; live mode uses the real time when the page loads.
 */
export const NOW = IS_LIVE ? Date.now() : sampleNow();

/** What scores depend on besides the creator. */
interface Basis {
  settings: Settings;
  results: CampaignResult[];
  logged: string;
}
/** Logged campaign reach is blended across creators of the same size, so when a creator it was logged for changes size, niche or followers, everyone is re-scored. */
function basisFor(creators: Creator[], settings: Settings, results: CampaignResult[]): Basis {
  const withReach = new Set(results.filter((r) => r.reach !== null).map((r) => r.creatorId));
  const logged = withReach.size
    ? creators
        .filter((c) => withReach.has(c.id))
        .map((c) => `${c.id} ${c.platform} ${c.niche} ${c.followers}`)
        .sort()
        .join("|")
    : "";
  return { settings, results, logged };
}
const sameBasis = (a: Basis | null, b: Basis) => !!a && a.settings === b.settings && a.results === b.results && a.logged === b.logged;

let last: { creators: Creator[]; settings: Settings; results: CampaignResult[]; out: CreatorAnalysis[] } | null = null;
/** Each creator's analysis, kept while the basis stays the same: a change to one creator re-scores only that one. */
let perCreator = new WeakMap<Creator, CreatorAnalysis>();
let basis: Basis | null = null;
/** Creators whose scores came from the saved copy: right when saved, but measured against an earlier "now". */
let fromCopy = new WeakSet<Creator>();

export function analysesFor(creators: Creator[], settings: Settings, results: CampaignResult[]): CreatorAnalysis[] {
  if (last && last.creators === creators && last.settings === settings && last.results === results) return last.out;
  const b = basisFor(creators, settings, results);
  if (!sameBasis(basis, b)) {
    perCreator = new WeakMap();
    basis = b;
  }
  const out = creators.map((c) => {
    let a = perCreator.get(c);
    if (!a) perCreator.set(c, (a = analyzeCreator(c, settings, NOW, results, creators)));
    return a;
  });
  last = { creators, settings, results, out };
  return out;
}

/** A creator's finished view, if there is one. */
export function finishedView(c: Creator): CreatorView | undefined {
  const a = perCreator.get(c);
  return a && viewFor(a);
}

/** Start from the scores in the saved copy. */
export function startFromSaved(creators: Creator[], settings: Settings, results: CampaignResult[], views: CreatorView[]) {
  basis = basisFor(creators, settings, results);
  perCreator = new WeakMap();
  fromCopy = new WeakSet();
  last = null;
  for (const v of views) {
    perCreator.set(v.a.creator, v.a);
    rememberView(v);
    fromCopy.add(v.a.creator);
  }
}

/**
 * Score a list ahead of showing it, in short slices so the page keeps responding. Creators already scored on this
 * visit are skipped; scores from the saved copy are worked out again unless `trustCopy`. Nothing changes on screen
 * until all are done.
 */
export async function scoreAhead(creators: Creator[], settings: Settings, results: CampaignResult[], { trustCopy = false, slice = SLICE_MS } = {}): Promise<void> {
  const began = basis;
  const b = basisFor(creators, settings, results);
  const same = sameBasis(began, b);
  const todo = creators.filter((c) => !same || (!trustCopy && fromCopy.has(c)) || !finishedView(c));
  const done: CreatorView[] = [];
  await inSlices(todo, (c) => {
    done.push(creatorView(analyzeCreator(c, settings, NOW, results, creators), NOW));
  }, slice);
  if (!sameBasis(basis, b)) {
    // The team changed the settings or results meanwhile: these scores are already out of date.
    if (basis && basis !== began && (basis.settings !== settings || basis.results !== results)) return;
    perCreator = new WeakMap();
    basis = b;
  }
  for (const v of done) {
    perCreator.set(v.a.creator, v.a);
    rememberView(v);
  }
  if (!trustCopy) fromCopy = new WeakSet();
  last = null;
}

/** Longest stretch of work before the browser gets a turn: short enough that scrolling stays smooth. */
const SLICE_MS = 12;
/** While only placeholders are showing: clicks still answer at once, and less time goes on redrawing between slices. */
export const LOADING_SLICE_MS = 45;
/** Run through a list without freezing the page. */
export async function inSlices<T>(items: T[], each: (item: T) => void, slice = SLICE_MS): Promise<void> {
  let began = performance.now();
  for (const item of items) {
    each(item);
    if (performance.now() - began < slice) continue;
    await breathe();
    began = performance.now();
  }
}
/** Let the browser draw and answer clicks. A message, because timers are slowed to one a second in background tabs. */
function breathe(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}
