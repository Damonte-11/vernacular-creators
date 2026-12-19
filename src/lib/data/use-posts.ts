"use client";
import { useEffect, useRef, type RefObject } from "react";
import { isLight } from "../light-creators";
import type { Creator } from "../types";
import { actions } from "./store";

/** Load these creators' captions, links and covers, if they haven't been yet. */
export function useFullPosts(creators: Creator[]) {
  const ids = creators
    .filter(isLight)
    .map((c) => c.id)
    .join(",");
  useEffect(() => {
    if (ids) void actions.loadPosts(ids.split(","));
  }, [ids]);
}

/** The same for one creator in a long list: only once its card is on screen or about to be. */
export function useFullPostsWhenSeen<T extends Element>(creator: Creator): RefObject<T | null> {
  const ref = useRef<T>(null);
  const light = isLight(creator);
  useEffect(() => {
    if (!light || !ref.current) return;
    const seen = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        seen.disconnect();
        void actions.loadPosts([creator.id]);
      },
      { rootMargin: "600px 0px" },
    );
    seen.observe(ref.current);
    return () => seen.disconnect();
  }, [creator.id, light]);
  return ref;
}
