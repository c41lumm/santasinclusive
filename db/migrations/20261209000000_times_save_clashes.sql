-- Visit times: saving no longer fails because of days that have already happened, and when bookings are in
-- the way the error lists every day and time affected (in DETAIL, as "YYYY-MM-DD HH:MI, ..."), across the
-- whole season, so the admin can say exactly which families to move.

create or replace function regenerate_slots(p_day date) returns int
language plpgsql security definer set search_path = public as $$
declare
  s seasons; d opening_days; t time; wanted time[] := '{}'; n int; v_clash text;
begin
  if not (is_admin() or is_server()) then raise exception 'NOT_ALLOWED'; end if;
  -- Days before today in the UK are history: leave their times and bookings exactly as they were
  if p_day < (now() at time zone 'Europe/London')::date then return 0; end if;
  select * into s from seasons where year = extract(year from p_day)::int;
  if s is null then raise exception 'NO_SEASON'; end if;
  select * into d from opening_days where day = p_day;

  if d is not null and not d.closed then
    t := d.opens_at;
    while t + make_interval(mins => s.visit_minutes) <= d.closes_at
          and t + make_interval(mins => s.visit_minutes) > t loop
      wanted := wanted || t;
      t := t + make_interval(mins => s.visit_minutes + s.gap_minutes);
    end loop;
  end if;

  select string_agg(distinct p_day::text || ' ' || to_char(sl.starts_at, 'HH24:MI'), ', ') into v_clash
  from slots sl join bookings b on b.slot_id = sl.id
  where sl.day = p_day and b.status in ('pending_review', 'confirmed')
    and (not (sl.starts_at = any(wanted))
         or exists (select 1 from blocked_times bt
                    where (bt.day = p_day or (bt.day is null and not coalesce(d.own_breaks, false))) and bt.starts_at = sl.starts_at));
  if v_clash is not null then
    raise exception 'BOOKINGS_AFFECTED' using detail = v_clash, hint = 'Move the families booked at these times first';
  end if;

  select string_agg(p_day::text || ' ' || to_char(sl.starts_at, 'HH24:MI'), ', ') into v_clash
  from slots sl
  where sl.day = p_day and sl.starts_at = any(wanted)
    and (select count(*) from bookings b where b.slot_id = sl.id and b.status in ('pending_review', 'confirmed')) > s.families_per_slot;
  if v_clash is not null then
    raise exception 'BOOKINGS_AFFECTED' using detail = v_clash, hint = 'Some times have more families than the new limit';
  end if;

  -- remove unused times; keep ones with cancelled history but hide them
  delete from slots sl where sl.day = p_day and not (sl.starts_at = any(wanted))
    and not exists (select 1 from bookings b where b.slot_id = sl.id);
  update slots sl set blocked = true where sl.day = p_day and not (sl.starts_at = any(wanted));

  insert into slots (day, starts_at, ends_at, capacity, blocked)
  select p_day, w, w + make_interval(mins => s.visit_minutes), s.families_per_slot,
         exists (select 1 from blocked_times bt where (bt.day = p_day or (bt.day is null and not coalesce(d.own_breaks, false))) and bt.starts_at = w)
  from unnest(wanted) as w
  on conflict (day, starts_at) do update
    set ends_at = excluded.ends_at, capacity = excluded.capacity, blocked = excluded.blocked;

  get diagnostics n = row_count;
  return n;
end $$;

-- Checks every day before giving up, so one save reports all the clashes, not just the first day's
create or replace function regenerate_season(p_year int) returns void
language plpgsql security definer set search_path = public as $$
declare d date; v_detail text; v_all text[] := '{}';
begin
  if not (is_admin() or is_server()) then raise exception 'NOT_ALLOWED'; end if;
  for d in select day from opening_days where extract(year from day)::int = p_year order by day loop
    begin
      perform regenerate_slots(d);
    exception when others then
      if sqlerrm <> 'BOOKINGS_AFFECTED' then raise; end if;
      get stacked diagnostics v_detail = pg_exception_detail;
      v_all := v_all || v_detail;
    end;
  end loop;
  if array_length(v_all, 1) > 0 then
    raise exception 'BOOKINGS_AFFECTED' using detail = array_to_string(v_all, ', '),
      hint = 'Move the families booked at these times first';
  end if;
end $$;
