-- A light copy of the creators list, so the app opens quickly: each creator with only the numbers their score
-- needs from each post. Captions, links and cover images are loaded later, for the creators on screen.
-- Adds one read-only function and one index; it doesn't change any saved data.
-- Paste into Supabase → SQL Editor → New query, and click Run. Safe to run more than once.

-- Holds just the numbers, so the list can be read without opening every post's full row.
create index if not exists posts_numbers_idx on public.posts (creator_id, posted_at desc)
  include (type, likes, comments, views, duration_seconds, excluded);

-- Returns [{ c: creator row, p: [[type, posted at (seconds), likes, comments, views, length, set aside], …], s: follower history }, …].
-- p_since: only creators added or refreshed after this moment.
create or replace function public.creators_light(p_from integer default 0, p_size integer default 500, p_since timestamptz default null)
returns json
language sql
stable
security invoker -- the signed-in person's own access rules apply
set search_path = ''
as $$
  with page as (
    select * from public.creators c
    where p_since is null or c.created_at > p_since or c.last_fetched_at > p_since
    order by c.id
    offset greatest(p_from, 0) limit greatest(p_size, 0)
  )
  select coalesce(json_agg(json_build_object('c', row_to_json(page), 'p', posts.list, 's', snaps.list) order by page.id), '[]'::json)
  from page
  cross join lateral (
    select coalesce(json_agg(json_build_array(
      p.type, trim_scale(extract(epoch from p.posted_at)), p.likes, p.comments, p.views, p.duration_seconds, p.excluded::int
    ) order by p.posted_at desc), '[]'::json) as list
    from public.posts p where p.creator_id = page.id
  ) posts
  cross join lateral (
    select coalesce(json_agg(json_build_object('followers', s.followers, 'captured_at', s.captured_at) order by s.captured_at), '[]'::json) as list
    from public.creator_snapshots s where s.creator_id = page.id
  ) snaps
$$;

revoke all on function public.creators_light(integer, integer, timestamptz) from public, anon;
grant execute on function public.creators_light(integer, integer, timestamptz) to authenticated, service_role;
notify pgrst, 'reload schema';

-- Check: every post's numbers in the light list against the real ones. "differences" must be 0.
with light as (
  select (x -> 'c' ->> 'id')::uuid as creator_id, p ->> 0 as type, (p ->> 1)::numeric as at, (p ->> 2)::bigint as likes,
    (p ->> 3)::bigint as comments, (p ->> 4)::bigint as views, (p ->> 5)::bigint as seconds, (p ->> 6)::int as excluded
  from json_array_elements(public.creators_light(0, 1000000)) x, json_array_elements(x -> 'p') p
), saved as (
  select creator_id, type, extract(epoch from posted_at)::numeric as at, likes::bigint, comments::bigint, views::bigint,
    duration_seconds::bigint as seconds, excluded::int
  from public.posts
)
select (select count(*) from public.creators) as creators, (select count(*) from saved) as posts,
  (select count(*) from (select * from saved except all select * from light) a)
  + (select count(*) from (select * from light except all select * from saved) b) as differences;
