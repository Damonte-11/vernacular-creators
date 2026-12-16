/**
 * The app lives at vernacularltd.com/creators. Next.js adds this to its own
 * links, pages and files; anything we build by hand (fetch calls, redirects,
 * links we copy or send) goes through withBase.
 */
export const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

export const withBase = (path: string) => `${BASE_PATH}${path}`;
