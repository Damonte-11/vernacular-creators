import type { SheetLayout } from "../sheet-sync";
import type {
  CampaignResult,
  Creator,
  CreatorEdits,
  PostCheck,
  Project,
  ProjectCreator,
  ProjectDocument,
  ProjectFields,
  ProjectPost,
  Settings,
} from "../types";

/** A post link being added: everything except what the app fills in. */
export type NewProjectPost = Pick<ProjectPost, "url" | "platform" | "creatorId" | "postedDate" | "source">;
export type SheetRequest =
  | { action: "read-layout"; tab?: string | null }
  | { action: "confirm-layout"; layout: SheetLayout }
  | { action: "sync" }
  | { action: "hook" };
export type NewProjectDocument = Pick<ProjectDocument, "kind" | "title" | "url">;

export interface AppState {
  /** False until this browser has loaded the settings, projects and results. */
  ready: boolean;
  /** False until the creators list is loaded too. Pages that don't need all of it only wait for `ready`. */
  creatorsReady: boolean;
  /** True while the page shows this browser's saved copy and the database hasn't answered yet. */
  stale?: boolean;
  /** Last problem loading or saving, shown to the team. */
  error: string | null;
  creators: Creator[];
  settings: Settings;
  campaignResults: CampaignResult[];
  projects: Project[];
}

export interface Actions {
  updateSettings(patch: Partial<Settings>): void;
  resetSettings(): void;
  editCreator(id: string, patch: CreatorEdits): Promise<void>;
  /** Set a post aside (e.g. a known paid ad) or bring it back. */
  setPostExcluded(creatorId: string, postId: string, excluded: boolean): Promise<void>;
  /** Put a freshly looked-up creator into the list (replacing an older copy). */
  upsertCreator(creator: Creator): void;
  /** Load these creators' full posts (captions, links, covers), and the creators themselves if they aren't here yet. */
  loadPosts(ids: string[]): Promise<void>;
  /** Delete creators from the database (and from every project). */
  removeCreators(ids: string[]): Promise<void>;
  logCampaignResult(result: Omit<CampaignResult, "id" | "loggedAt">): Promise<void>;
  deleteCampaignResult(id: string): Promise<void>;
  /** Returns the new project's ID, or "" if it couldn't be saved. */
  createProject(fields: ProjectFields & Pick<Project, "name" | "startDate" | "endDate">): Promise<string>;
  updateProject(id: string, fields: ProjectFields): Promise<void>;
  deleteProject(id: string): Promise<void>;
  /** Book creators on a project, or change their due date and number of posts. */
  upsertProjectCreators(projectId: string, items: ProjectCreator[]): Promise<void>;
  removeProjectCreators(projectId: string, creatorIds: string[]): Promise<void>;
  /** Add post links. Links already on the project are skipped. Returns how many were added. */
  addProjectPosts(projectId: string, posts: NewProjectPost[]): Promise<number>;
  updateProjectPost(projectId: string, postId: string, patch: Partial<Pick<ProjectPost, "creatorId" | "postedDate" | "problem">>): Promise<void>;
  /** Save a reading of a post's numbers (typed in, or read automatically). */
  addPostCheck(projectId: string, postId: string, check: PostCheck): Promise<void>;
  removeProjectPosts(projectId: string, postIds: string[]): Promise<void>;
  /** Keep a link (or, live only, an uploaded file) with the project. */
  addProjectDocument(projectId: string, doc: NewProjectDocument, file?: File): Promise<void>;
  removeProjectDocument(projectId: string, docId: string): Promise<void>;
  /** The sheet agent: read the layout, confirm it, or sync the project's Google Sheet now. */
  sheetAgent(projectId: string, request: SheetRequest): Promise<{ message: string; needsLayout?: boolean; token?: string }>;
  /**
   * Make (or remake) the project's end-of-campaign report, in one go: read the attached documents into the brief,
   * watch the posts' videos, read the comments and numbers, then write the draft. `onProgress` hears each step.
   * Returns what happened, in words.
   */
  generateReport(projectId: string, onProgress?: (step: string) => void): Promise<string>;
  /** Search the whole database by name or handle (live: asks the server, so creators added since the page opened are found too). */
  searchCreators(query: string): Promise<Creator[]>;
  /** Read the numbers of this project's posts that are due a check, now. Returns what happened, in words. */
  checkPostNumbers(projectId: string): Promise<string>;
  /** A link to open an uploaded document (signed and short-lived in live mode). */
  documentLink(doc: ProjectDocument): Promise<string | null>;
  clearError(): void;
  /** Demo only: wipe everything saved in this browser. */
  resetEverything(): void;
}

export interface Backend {
  subscribe(listener: () => void): () => void;
  getSnapshot(): AppState;
  getServerSnapshot(): AppState;
  actions: Actions;
}
