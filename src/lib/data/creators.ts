"use client";
import { useMemo } from "react";
import type { Creator, CreatorAnalysis } from "../types";
import { analysesFor, NOW } from "./scoring";
import { useAppState } from "./store";

export { NOW };

/** Every creator in the database, with the team's edits applied. */
export function useCreators(): Creator[] {
  return useAppState().creators;
}

/** Every creator with metrics, reach, flags and score worked out. */
export function useAnalyses(): CreatorAnalysis[] {
  const { creators, settings, campaignResults } = useAppState();
  return useMemo(() => analysesFor(creators, settings, campaignResults), [creators, settings, campaignResults]);
}

export function useAnalysis(id: string): CreatorAnalysis | undefined {
  const all = useAnalyses();
  return all.find((a) => a.creator.id === id);
}

export function findByHandle(creators: Creator[], platform: Creator["platform"], handle: string): Creator | undefined {
  const h = normalizeHandle(handle);
  return creators.find((c) => c.platform === platform && (c.handle.toLowerCase() === h.toLowerCase() || c.platformId.toLowerCase() === h.toLowerCase()));
}

/** Accepts "@name", "name", or a profile/channel URL. Keeps case (YouTube channel IDs need it). */
export function normalizeHandle(input: string): string {
  let h = input.trim();
  const url = h.match(/(?:instagram\.com|youtube\.com|tiktok\.com)\/(?:@|c\/|user\/|channel\/)?([^/?#\s]+)/i);
  if (url) h = url[1];
  h = h.replace(/^@/, "");
  return /^UC[A-Za-z0-9_-]{22}$/.test(h) ? h : h.toLowerCase();
}
