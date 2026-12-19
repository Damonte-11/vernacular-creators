"use client";
import { withBase } from "@/lib/base-path";
/**
 * Live mode: everything is stored in Supabase and shared by the whole team.
 * Changes show straight away in this browser and are saved in the background;
 * if a save fails, the error is shown and the data is reloaded.
 */
import { supabaseBrowser } from "../supabase/browser";
import {
  campaignResultFromRow,
  CREATOR_SELECT,
  creatorFromRow,
  settingsFromRow,
  settingsToRow,
  PROJECT_SELECT,
  projectFieldsToRow,
  projectFromRow,
  type ProjectRow,
  type CampaignResultRow,
  type CreatorRow,
  type SettingsRow,
} from "../supabase/mappers";
import { DEFAULT_COMMENT_CAP, emptyBrief, normaliseUrl, todayLagos } from "../projects";
import type { Creator, Project, ProjectPost, Settings } from "../types";
import { DEFAULT_SETTINGS, upsertCreators } from "./demo-store";
import type { AppState, Backend } from "./types";
import { readCache, writeCache } from "./local-cache";
import { creatorFromLight, isLight, mergeLight, sameData, type LightRow } from "../light-creators";
import { packCreators, unpackCreators } from "./saved-copy";
import { finishedView, LOADING_SLICE_MS, scoreAhead, startFromSaved } from "./scoring";

const EMPTY: AppState = { ready: false, creatorsReady: false, error: null, creators: [], settings: DEFAULT_SETTINGS, campaignResults: [], projects: [] };

let state: AppState = EMPTY;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function set(patch: Partial<AppState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

const db = () => supabaseBrowser();

/** When this browser last fetched creators, so later checks only ask for what changed since. */
let syncedAt: string | null = null;
/** How often to look for creators added or refreshed elsewhere while the tab is open. */
const SYNC_EVERY_MS = 120_000;

/**
 * Pick up creators that were added or refreshed since the last load: by the
 * hourly background import, discovery, the daily refresh or a teammate.
 */
async function syncCreators() {
  if (!state.creatorsReady || !syncedAt) return;
  const since = syncedAt;
  const startedAt = new Date().toISOString();
  const changed: Creator[] = [];
  try {
    for (let from = 0; ; from += LOAD_PAGE) {
      const rows = await fetchSlice(from, LOAD_PAGE, since);
      changed.push(...rows);
      if (rows.length < LOAD_PAGE) break;
    }
  } catch {
    return; // a passing network problem: try again next time
  }
  syncedAt = startedAt;
  if (changed.length === 0) return;
  const byId = new Map(changed.map((c) => [c.id, c]));
  const kept = state.creators.map((c) => byId.get(c.id) ?? c);
  const have = new Set(state.creators.map((c) => c.id));
  set({ creators: [...kept, ...changed.filter((c) => !have.has(c.id))] });
}

let syncTimer: ReturnType<typeof setInterval> | null = null;
function startSyncing() {
  if (syncTimer || typeof window === "undefined") return;
  syncTimer = setInterval(() => {
    if (document.visibilityState === "visible") void syncCreators();
  }, SYNC_EVERY_MS);
  // Coming back to the tab after a while: check straight away.
  const onVisible = () => document.visibilityState === "visible" && void syncCreators();
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);
}

type Loaded = Pick<AppState, "creators" | "settings" | "campaignResults" | "projects">;

/** This browser's saved copy: see saved-copy.ts. */
interface Saved extends Omit<Loaded, "creators"> {
  creators: string[];
  /** The version of the app that worked out the scores: another version may score differently. */
  build: string;
}
const BUILD = process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA ?? "dev";

/** Show this browser's copy, with its finished scores. */
async function showSaved(userId: string) {
  const saved = await readCache<Saved>(userId);
  if (!saved) return;
  const { creators: parts, build, ...rest } = saved;
  const { creators, views } = await unpackCreators(parts);
  startFromSaved(creators, rest.settings, rest.campaignResults, build === BUILD ? views : []);
  // Only those saved without a score; the rest are measured again once the fresh list is in.
  await scoreAhead(creators, rest.settings, rest.campaignResults, { trustCopy: true, slice: LOADING_SLICE_MS });
  set({ ...rest, creators, ready: true, creatorsReady: true, stale: true, error: null });
}

async function keepSaved(userId: string, shown: Creator[], fresh: Creator[], rest: Omit<Loaded, "creators">) {
  // Creators shown with their full posts are saved light like the rest.
  const light = new Map(fresh.map((c) => [c.id, c]));
  const creators = shown.map((c) => (isLight(c) || c.posts.length === 0 ? c : light.get(c.id)!));
  await writeCache<Saved>(userId, { ...rest, creators: await packCreators(creators, finishedView), build: BUILD });
}

/** Creators per request of the light list. */
const LOAD_PAGE = 500;
/** Requests at a time: enough to overlap the waiting, few enough that the database doesn't hit its time limit. */
const LOAD_AT_ONCE = 3;
/** Creators per request when loading full posts, which are about ten times heavier. */
const FULL_PAGE = 25;
/** The light list needs migration 0023; until it's run, the full rows are loaded as before. */
let lightMissing = false;

/** One request for a slice of creators, light when the database can. */
async function requestSlice(from: number, size: number, since: string | null): Promise<{ creators: Creator[] } | { error: unknown }> {
  if (!lightMissing) {
    const r = await db().rpc("creators_light", { p_from: from, p_size: size, p_since: since });
    if (!r.error) return { creators: (r.data as LightRow[]).map(creatorFromLight) };
    if (r.error.code !== "PGRST202") return { error: r.error };
    lightMissing = true;
  }
  let q = db().from("creators").select(CREATOR_SELECT);
  if (since) q = q.or(`created_at.gt.${since},last_fetched_at.gt.${since}`);
  const r = await q.order("id").range(from, from + size - 1);
  return r.error ? { error: r.error } : { creators: (r.data as CreatorRow[]).map(creatorFromRow) };
}

/** One slice of creators; if the database runs out of time on it, the slice is split in two and tried again. */
async function fetchSlice(from: number, size: number, since: string | null = null): Promise<Creator[]> {
  const r = await requestSlice(from, size, since);
  if ("creators" in r) return r.creators;
  if (size <= 25) throw r.error;
  const half = Math.ceil(size / 2);
  return [...(await fetchSlice(from, half, since)), ...(await fetchSlice(from + half, size - half, since))];
}

/** Every creator, a few pages at a time, until a page comes back short. */
async function fetchCreators(onPage: (creators: Creator[]) => void) {
  const pages: Creator[][] = [];
  let next = 0;
  let done = false;
  const worker = async () => {
    while (!done) {
      const i = next++;
      pages[i] = await fetchSlice(i * LOAD_PAGE, LOAD_PAGE);
      onPage(pages[i]);
      if (pages[i].length < LOAD_PAGE) done = true;
    }
  };
  await Promise.all(Array.from({ length: LOAD_AT_ONCE }, worker));
  // A creator added while loading can shift the pages; keep each one once. The next sync picks up anything missed.
  return [...new Map(pages.flat().map((c) => [c.id, c])).values()];
}

/** Creators whose full posts are wanted, gathered for a moment so a screenful of cards makes one request. */
let wanted = new Set<string>();
let wantedLoad: Promise<void> | null = null;

async function loadWanted() {
  await new Promise((r) => setTimeout(r, 20));
  const ids = [...wanted];
  wanted = new Set();
  wantedLoad = null;
  const chunks = Array.from({ length: Math.ceil(ids.length / FULL_PAGE) }, (_, i) => ids.slice(i * FULL_PAGE, (i + 1) * FULL_PAGE));
  await Promise.all(
    chunks.map(async (chunk) => {
      const { data, error } = await db().from("creators").select(CREATOR_SELECT).in("id", chunk);
      if (error) return; // the numbers are already on screen; covers try again the next time they're shown
      const full = new Map((data as CreatorRow[]).map((r) => [r.id, creatorFromRow(r)]));
      const have = new Set(state.creators.map((c) => c.id));
      set({
        creators: [
          // Only the posts are swapped in, so an edit still being saved isn't undone.
          ...state.creators.map((c) => (full.has(c.id) ? { ...c, posts: full.get(c.id)!.posts } : c)),
          ...[...full.values()].filter((c) => !have.has(c.id)),
        ],
      });
    }),
  );
}

async function loadAll() {
  // On the first load, show this browser's copy straight away (if there is one) while the database catches up.
  const userId = (await db().auth.getSession()).data.session?.user.id ?? null;
  if (!state.ready && userId) {
    // A copy that can't be read is the same as no copy.
    await showSaved(userId).catch(() => undefined);
  }
  try {
    const began = state;
    syncedAt = new Date().toISOString();
    const arrived: Creator[][] = [];
    let onPage = (page: Creator[]) => void arrived.push(page);
    const creatorsLoad = fetchCreators((page) => onPage(page));
    creatorsLoad.catch(() => undefined); // if the rest fails first, that's the error shown
    const [settings, results, projects] = await Promise.all([
      db().from("settings").select("*").eq("id", 1).maybeSingle<SettingsRow>(),
      db().from("campaign_results").select("*").order("logged_at"),
      db().from("projects").select(PROJECT_SELECT).order("created_at"),
    ]);
    for (const r of [settings, results]) if (r.error) throw r.error;
    // Projects need migration 0012; until it's run, the rest of the app still works.
    const projectsMissing = !!projects.error && /project/.test(projects.error.message);
    if (projects.error && !projectsMissing) throw projects.error;
    const rest: Omit<Loaded, "creators"> = {
      settings: settingsFromRow(settings.data),
      campaignResults: ((results.data ?? []) as CampaignResultRow[]).map(campaignResultFromRow),
      projects: projectsMissing ? [] : ((projects.data ?? []) as ProjectRow[]).map(projectFromRow),
    };
    const error = projectsMissing ? `Projects need a small database update: ${message(projects.error)}` : null;
    // What scores depend on: the same object while nothing changed, and whatever the team changed while this loaded wins.
    const basis = () => ({
      settings: state.settings !== began.settings ? state.settings : sameData(state.settings, rest.settings) ? state.settings : rest.settings,
      campaignResults:
        state.campaignResults !== began.campaignResults
          ? state.campaignResults
          : sameData(state.campaignResults, rest.campaignResults)
            ? state.campaignResults
            : rest.campaignResults,
    });
    // Projects, settings and Home can open now; the creators follow. With creators already on screen, settings and
    // results wait for them, so everyone is scored once, not twice.
    set(state.creatorsReady ? { projects: rest.projects, error } : { ready: true, projects: rest.projects, ...basis(), error });
    // First visit: score each page while the next ones download. Not with logged reach, which is blended across everyone.
    const ahead: Promise<void>[] = [];
    if (!state.creatorsReady && !state.campaignResults.some((r) => r.reach !== null)) {
      onPage = (page) => void ahead.push(scoreAhead(page, state.settings, state.campaignResults, { slice: LOADING_SLICE_MS }));
      arrived.forEach(onPage);
    }
    const creators = await creatorsLoad;
    await Promise.all(ahead);
    const using = basis();
    await scoreAhead(mergeLight(state.creators, creators), using.settings, using.campaignResults, { slice: state.creatorsReady ? undefined : LOADING_SLICE_MS });
    // Merged again: someone may have opened a profile or edited a creator while these were being scored.
    const shown = mergeLight(state.creators, creators);
    set({ creatorsReady: true, stale: false, ...basis(), creators: shown });
    if (userId) void keepSaved(userId, shown, creators, { ...basis(), projects: rest.projects }).catch(() => undefined);
  } catch (e) {
    set({ ready: true, creatorsReady: true, stale: false, error: `Couldn't load data: ${message(e)}` });
  }
}

function reload() {
  loading = loadAll();
  return loading;
}

/** Run a save; on failure show the error and reload the true state. */
async function save(what: string, run: () => PromiseLike<{ error: unknown }>) {
  const { error } = await run();
  if (error) {
    set({ error: `Couldn't save ${what}: ${message(error)}` });
    await reload();
  }
}

function message(e: unknown): string {
  const text = e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
  if (/column/i.test(text) && /excluded|min_post_age_hours_youtube/.test(text)) {
    return "the database needs a small update first. Run the files 0002 and 0003 from supabase/migrations in Supabase's SQL Editor (see docs/SETUP.md).";
  }
  if (/column/i.test(text) && /\b(status|rate|labels|notes|email)\b/.test(text)) {
    return "the database needs a small update first. Run 0009_lists.sql from supabase/migrations in Supabase's SQL Editor (see docs/SETUP.md).";
  }
  if (/discovery|discovered_/.test(text)) {
    return "the database needs a small update first. Run 0010_discovery.sql from supabase/migrations in Supabase's SQL Editor (see docs/SETUP.md).";
  }
  if (/auto_link_from_bio/.test(text)) {
    return "the database needs a small update first. Run 0008_auto_link.sql from supabase/migrations in Supabase's SQL Editor (see docs/SETUP.md).";
  }
  if (/project/.test(text) && /(relation|table|schema cache|does not exist|could not find)/i.test(text)) {
    return "run 0012_projects.sql from supabase/migrations in Supabase's SQL Editor (see docs/SETUP.md).";
  }
  if (/person_id/.test(text)) {
    return "the database needs a small update first. Run 0007_linked_accounts.sql from supabase/migrations in Supabase's SQL Editor (see docs/SETUP.md).";
  }
  return text;
}

let settingsTimer: ReturnType<typeof setTimeout> | null = null;
function saveSettingsSoon(s: Settings) {
  // Sliders fire many changes a second; save once they stop moving.
  if (settingsTimer) clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => {
    void save("settings", () =>
      db()
        .from("settings")
        .update({ ...settingsToRow(s), updated_at: new Date().toISOString() })
        .eq("id", 1),
    );
  }, 600);
}

export const liveBackend: Backend = {
  subscribe(listener) {
    listeners.add(listener);
    loading ??= loadAll();
    startSyncing();
    return () => listeners.delete(listener);
  },
  getSnapshot: () => state,
  getServerSnapshot: () => EMPTY,
  actions: {
    updateSettings(patch) {
      const settings = { ...state.settings, ...patch };
      set({ settings });
      saveSettingsSoon(settings);
    },
    resetSettings() {
      set({ settings: DEFAULT_SETTINGS });
      saveSettingsSoon(DEFAULT_SETTINGS);
    },
    async editCreator(id, patch) {
      set({ creators: state.creators.map((c) => (c.id === id ? { ...c, ...patch } : c)) });
      const row: Record<string, unknown> = {};
      if (patch.niche !== undefined) row.niche = patch.niche;
      if (patch.city !== undefined) row.city = patch.city;
      if (patch.country !== undefined) row.country = patch.country;
      if (patch.notes !== undefined) row.notes = patch.notes;
      if (patch.tags !== undefined) row.tags = patch.tags;
      if (patch.personId !== undefined) row.person_id = patch.personId;
      if (patch.email !== undefined) row.email = patch.email;
      await save("the creator", () => db().from("creators").update(row).eq("id", id));
    },
    async setPostExcluded(creatorId, postId, excluded) {
      const creator = state.creators.find((c) => c.id === creatorId);
      const post = creator?.posts.find((p) => p.id === postId);
      if (!creator || !post || isLight(creator)) return;
      set({
        creators: state.creators.map((c) => (c.id === creatorId ? { ...c, posts: c.posts.map((p) => (p.id === postId ? { ...p, excluded } : p)) } : c)),
      });
      await save("the post", () => db().from("posts").update({ excluded }).eq("creator_id", creatorId).eq("platform_post_id", post.platformPostId));
    },
    upsertCreator(creator) {
      const exists = state.creators.some((c) => c.id === creator.id);
      set({ creators: exists ? state.creators.map((c) => (c.id === creator.id ? creator : c)) : [...state.creators, creator] });
    },
    async loadPosts(ids) {
      const have = new Map(state.creators.map((c) => [c.id, c]));
      const missing = ids.filter((id) => !have.has(id) || isLight(have.get(id)!));
      if (missing.length === 0) return;
      missing.forEach((id) => wanted.add(id));
      await (wantedLoad ??= loadWanted());
    },
    async removeCreators(ids) {
      if (ids.length === 0) return;
      const gone = new Set(ids);
      set({
        creators: state.creators.filter((c) => !gone.has(c.id)),
      });
      // Keep discovery from finding them again.
      await save("discovery", () =>
        db()
          .from("discovery_candidates")
          .update({ status: "ignored", reason: "Removed by the team", decided_at: new Date().toISOString() })
          .in("creator_id", ids),
      );
      await save("the creators", () => db().from("creators").delete().in("id", ids));
    },
    async logCampaignResult(result) {
      const { data, error } = await db()
        .from("campaign_results")
        .insert({
          creator_id: result.creatorId,
          post_url: result.postUrl,
          reach: result.reach,
          impressions: result.impressions,
          views: result.views,
          logged_by: result.loggedBy,
        })
        .select("*")
        .single<CampaignResultRow>();
      if (error) {
        set({ error: `Couldn't save the result: ${message(error)}` });
        return;
      }
      set({ campaignResults: [...state.campaignResults, campaignResultFromRow(data)] });
    },
    async deleteCampaignResult(id) {
      set({ campaignResults: state.campaignResults.filter((r) => r.id !== id) });
      await save("the result", () => db().from("campaign_results").delete().eq("id", id));
    },
    async createProject(fields) {
      const { data, error } = await db()
        .from("projects")
        .insert({ comment_cap: DEFAULT_COMMENT_CAP, brief: emptyBrief(), ...projectFieldsToRow(fields) })
        .select(PROJECT_SELECT)
        .single<ProjectRow>();
      if (error) {
        set({ error: `Couldn't create the project: ${message(error)}` });
        return "";
      }
      const project = projectFromRow(data);
      set({ projects: [...state.projects, project] });
      return project.id;
    },
    async updateProject(id, fields) {
      setProject(id, (p) => ({ ...p, ...fields }));
      await save("the project", () => db().from("projects").update(projectFieldsToRow(fields)).eq("id", id));
    },
    async deleteProject(id) {
      set({ projects: state.projects.filter((p) => p.id !== id) });
      await save("the project", () => db().from("projects").delete().eq("id", id));
    },
    async upsertProjectCreators(projectId, items) {
      if (items.length === 0) return;
      setProject(projectId, (p) => ({ ...p, creators: upsertCreators(p.creators, items) }));
      await save("the project", () =>
        db()
          .from("project_creators")
          .upsert(items.map((i) => ({ project_id: projectId, creator_id: i.creatorId, due_date: i.dueDate, posts_agreed: i.postsAgreed }))),
      );
    },
    async removeProjectCreators(projectId, creatorIds) {
      if (creatorIds.length === 0) return;
      const gone = new Set(creatorIds);
      setProject(projectId, (p) => ({
        ...p,
        creators: p.creators.filter((c) => !gone.has(c.creatorId)),
        posts: p.posts.map((x) => (x.creatorId && gone.has(x.creatorId) ? { ...x, creatorId: null } : x)),
      }));
      await save("the project", () => db().from("project_creators").delete().eq("project_id", projectId).in("creator_id", creatorIds));
      await save("the project", () => db().from("project_posts").update({ creator_id: null }).eq("project_id", projectId).in("creator_id", creatorIds));
    },
    async addProjectPosts(projectId, posts) {
      const project = state.projects.find((p) => p.id === projectId);
      if (!project) return 0;
      const have = new Set(project.posts.map((x) => normaliseUrl(x.url)));
      const rows = [];
      for (const x of posts) {
        const key = normaliseUrl(x.url);
        if (have.has(key)) continue;
        have.add(key);
        rows.push({
          project_id: projectId,
          creator_id: x.creatorId,
          url: x.url,
          url_key: key,
          platform: x.platform,
          posted_date: x.postedDate ?? todayLagos(),
          source: x.source,
        });
      }
      if (rows.length === 0) return 0;
      const { data, error } = await db().from("project_posts").upsert(rows, { onConflict: "project_id,url_key", ignoreDuplicates: true }).select("*");
      if (error) {
        set({ error: `Couldn't add the links: ${message(error)}` });
        return 0;
      }
      const added = projectFromRow({ ...(project as unknown as ProjectRow), project_posts: data as ProjectRow["project_posts"] }).posts;
      setProject(projectId, (p) => ({ ...p, posts: [...p.posts, ...added] }));
      return added.length;
    },
    async updateProjectPost(projectId, postId, patch) {
      const post = state.projects.find((p) => p.id === projectId)?.posts.find((x) => x.id === postId);
      const confirming = !!patch.creatorId;
      setProject(projectId, (p) => ({
        ...p,
        posts: p.posts.map((x) => (x.id === postId ? { ...x, ...patch, ...(confirming ? { suggestedCreatorId: null, matchNote: null } : {}) } : x)),
      }));
      // A spelling from the sheet the team just matched: the agent remembers it.
      if (confirming && post?.sheetLabel) {
        void fetch(withBase(`/api/projects/${projectId}/sheet`), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "learn", label: post.sheetLabel, creatorId: patch.creatorId }),
        });
      }
      const row: Record<string, unknown> = {};
      if (confirming) Object.assign(row, { suggested_creator_id: null, match_note: null });
      if (patch.creatorId !== undefined) row.creator_id = patch.creatorId;
      if (patch.postedDate !== undefined) row.posted_date = patch.postedDate;
      if (patch.problem !== undefined) row.problem = patch.problem;
      await save("the post", () => db().from("project_posts").update(row).eq("id", postId));
    },
    async addPostCheck(projectId, postId, check) {
      let checks: ProjectPost["checks"] = [];
      setProject(projectId, (p) => ({
        ...p,
        posts: p.posts.map((x) => {
          if (x.id !== postId) return x;
          checks = [...x.checks.filter((c) => c.day !== check.day), check];
          return { ...x, checks, problem: null };
        }),
      }));
      await save("the numbers", () => db().from("project_posts").update({ checks, problem: null }).eq("id", postId));
    },
    async removeProjectPosts(projectId, postIds) {
      if (postIds.length === 0) return;
      const gone = new Set(postIds);
      setProject(projectId, (p) => ({ ...p, posts: p.posts.filter((x) => !gone.has(x.id)) }));
      await save("the posts", () => db().from("project_posts").delete().in("id", postIds));
    },
    async addProjectDocument(projectId, doc, file) {
      let filePath: string | null = null;
      if (file) {
        filePath = `${projectId}/${Date.now()}-${file.name.replace(/[^\w.\-]+/g, "_")}`;
        const up = await db()
          .storage.from("project-documents")
          .upload(filePath, file, { contentType: file.type || undefined });
        if (up.error) {
          set({ error: `Couldn't upload the file: ${message(up.error)}` });
          return;
        }
      }
      const { data, error } = await db()
        .from("project_documents")
        .insert({ project_id: projectId, kind: doc.kind, title: doc.title, url: doc.url, file_path: filePath })
        .select("*")
        .single<NonNullable<ProjectRow["project_documents"]>[number]>();
      if (error) {
        set({ error: `Couldn't save the document: ${message(error)}` });
        return;
      }
      setProject(projectId, (p) => ({
        ...p,
        documents: [...p.documents, { id: data.id, kind: data.kind, title: data.title, url: data.url, filePath: data.file_path, addedAt: data.added_at }],
      }));
    },
    async removeProjectDocument(projectId, docId) {
      const doc = state.projects.find((p) => p.id === projectId)?.documents.find((d) => d.id === docId);
      setProject(projectId, (p) => ({ ...p, documents: p.documents.filter((d) => d.id !== docId) }));
      await save("the document", () => db().from("project_documents").delete().eq("id", docId));
      if (doc?.filePath) await db().storage.from("project-documents").remove([doc.filePath]);
    },
    async sheetAgent(projectId, request) {
      const res = await fetch(withBase(`/api/projects/${projectId}/sheet`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string; needsLayout?: boolean; error?: string; token?: string };
      const { data } = await db().from("projects").select(PROJECT_SELECT).eq("id", projectId).single<ProjectRow>();
      if (data) setProject(projectId, () => projectFromRow(data));
      if (!res.ok) return { message: body.error ?? "The sheet agent didn't run. Please try again." };
      return { message: body.message ?? "Done.", needsLayout: body.needsLayout, token: body.token };
    },
    async generateReport(projectId, onProgress) {
      const post = async (path: string, body: object) => {
        const res = await fetch(withBase(`/api/projects/${projectId}/${path}`), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { ok: res.ok, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
      };
      const refresh = async () => {
        const { data } = await db().from("projects").select(PROJECT_SELECT).eq("id", projectId).single<ProjectRow>();
        if (data) setProject(projectId, () => projectFromRow(data));
      };
      const notes: string[] = [];
      // 1. The attached documents fill the brief.
      onProgress?.("Reading the brief documents…");
      const brief = await post("report", { step: "brief" });
      notes.push(brief.ok ? String(brief.body.message ?? "") : `Documents: ${String(brief.body.error ?? "couldn't be read")}`);
      await refresh();
      // 2. The videos, a few per request (each request has a time limit).
      const since = new Date().toISOString();
      let watched = 0;
      let failed = 0;
      for (let round = 0; round < 30; round++) {
        const left =
          state.projects.find((x) => x.id === projectId)?.posts.filter((x) => x.creatorId && (!x.contentReview || x.contentReview.problem)).length ?? 0;
        onProgress?.(`Watching the videos${round ? ` (${watched} watched, ${left} to go)` : ""}…`);
        const v = await post("videos", { since });
        await refresh();
        if (!v.ok) {
          notes.push(`Videos: ${String(v.body.error ?? "watching stopped early")}`);
          break;
        }
        watched += Number(v.body.watched ?? 0);
        failed += Number(v.body.failed ?? 0);
        if (!Number(v.body.left ?? 0) || !(Number(v.body.watched ?? 0) + Number(v.body.failed ?? 0))) {
          if (!watched && !failed && v.body.message && !/All watched/.test(String(v.body.message))) notes.push(String(v.body.message));
          break;
        }
      }
      if (watched || failed) notes.push(`Videos: ${watched} watched this time${failed ? `, ${failed} couldn't be (see the reasons in the table)` : ""}.`);
      // 3. Comments, numbers and the written draft.
      onProgress?.("Reading the comments and writing the report… (a few minutes)");
      const r = await post("report", { notes: notes.filter(Boolean) });
      await refresh();
      if (!r.ok) return String(r.body.error ?? "The report didn't finish. Please try again.");
      const rep = r.body.report as { commentsRead?: number; writtenBy?: string } | undefined;
      return `Report ready: ${rep?.commentsRead ?? 0} comments read${rep?.writtenBy === "ai" ? ", draft written by AI" : ""}. ${notes.filter(Boolean).join(" ")}`;
    },
    async searchCreators(query) {
      // Only letters, numbers, dots, underscores, dashes and spaces reach the database filter.
      const q = query
        .trim()
        .replace(/^@/, "")
        .replace(/[^\w. -]/g, "")
        .slice(0, 60);
      if (q.length < 2) return [];
      const { data, error } = await db()
        .from("creators")
        .select(CREATOR_SELECT)
        .or(`handle.ilike.%${q}%,name.ilike.%${q}%`)
        .order("followers", { ascending: false })
        .limit(8);
      if (error) {
        set({ error: `Couldn't search the database: ${message(error)}` });
        return [];
      }
      const found = (data as CreatorRow[]).map(creatorFromRow);
      // Keep this browser's copy up to date with creators added elsewhere (e.g. background imports).
      const have = new Set(state.creators.map((c) => c.id));
      const fresh = found.filter((c) => !have.has(c.id));
      if (fresh.length) set({ creators: [...state.creators, ...fresh] });
      return found;
    },
    async checkPostNumbers(projectId) {
      const res = await fetch(withBase(`/api/projects/${projectId}/check`), { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { checked?: number; problems?: number; waiting?: number; notes?: string[]; error?: string };
      if (!res.ok) return body.error ?? "The check didn't run. Please try again.";
      const { data, error } = await db().from("projects").select(PROJECT_SELECT).eq("id", projectId).single<ProjectRow>();
      if (!error && data) setProject(projectId, () => projectFromRow(data));
      const parts = [
        body.checked ? `Read ${body.checked} ${body.checked === 1 ? "post" : "posts"}.` : "",
        body.problems ? `${body.problems} couldn't be read (see Needs attention).` : "",
        body.waiting ? `${body.waiting} still waiting.` : "",
        ...(body.notes ?? []),
      ].filter(Boolean);
      return parts.length ? parts.join(" ") : "No posts with a creator and a posting date to read yet.";
    },
    async documentLink(doc) {
      if (!doc.filePath) return doc.url || null;
      const { data, error } = await db().storage.from("project-documents").createSignedUrl(doc.filePath, 600);
      if (error) {
        set({ error: `Couldn't open the file: ${message(error)}` });
        return null;
      }
      return data.signedUrl;
    },
    clearError() {
      set({ error: null });
    },
    resetEverything() {},
  },
};

function setProject(id: string, update: (p: Project) => Project) {
  set({ projects: state.projects.map((p) => (p.id === id ? update(p) : p)) });
}
