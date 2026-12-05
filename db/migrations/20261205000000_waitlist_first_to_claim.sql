-- Waitlist: a time that opens on the day or the day before goes to every family waiting for that day at once,
-- and the first to claim it gets it (an "open call"). Holding it for one family at a time, two hours each, meant
-- only two or three families heard about it before the visit. Times further ahead are still offered one family
-- at a time, as before.
--
-- An open call does not hold the time: anyone booking on the website can still take it. Families who miss out
-- keep their place on the waitlist for that day, and are offered the next time that opens.

alter table waitlist_entries add column open_call boolean not null default false;

-- Places taken: bookings, plus offers held for one family. Open calls hold nothing.
create or replace function slot_taken(p_slot uuid, p_except_offer uuid default null) returns int
language sql stable security definer set search_path = public as $$
  select (select count(*) from bookings where slot_id = p_slot and status in ('pending_review', 'confirmed'))::int
       + (select count(*) from waitlist_entries where offer_slot_id = p_slot and status = 'offered' and not open_call
            and offer_expires_at > now() and id is distinct from p_except_offer)::int
$$;

-- As before, but a time on the day or the next day goes to every matching family at once.
-- Returns one of the entries offered (callers only check whether anyone was).
create or replace function offer_next_waitlist(p_slot uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_slot slots; v_entry uuid; v_hold int; v_local timestamp; v_start timestamptz; v_visit timestamptz;
begin
  select * into v_slot from slots where id = p_slot for update;
  if v_slot is null or v_slot.blocked then return null; end if;
  if slot_taken(p_slot) >= v_slot.capacity then return null; end if;

  v_local := now() at time zone 'Europe/London';
  v_start := case when v_local::time between '08:00' and '20:00' then now()
                  when v_local::time > '20:00' then ((v_local::date + 1) + time '08:00') at time zone 'Europe/London'
                  else (v_local::date + time '08:00') at time zone 'Europe/London' end;
  v_visit := slot_starts(v_slot.day, v_slot.starts_at);
  if v_visit <= v_start + interval '30 minutes' then return null; end if;

  if v_slot.day <= v_local::date + 1 then
    -- Open call: everyone waiting for this day who could take it, unless an open call for it is already out
    if exists (select 1 from waitlist_entries where offer_slot_id = p_slot and status = 'offered' and open_call
               and offer_expires_at > now()) then
      return null;
    end if;
    with picked as (
      select id from waitlist_entries
      where status = 'waiting' and day = v_slot.day and not (p_slot = any(declined_slot_ids))
        and (time_pref = 'any' or (time_pref = 'morning' and v_slot.starts_at < '12:30')
             or (time_pref = 'afternoon' and v_slot.starts_at >= '12:30'))
      for update skip locked
    ), offered as (
      update waitlist_entries w set status = 'offered', open_call = true, offer_slot_id = p_slot, offer_token = gen_random_uuid(),
             offer_starts_at = v_start, offer_expires_at = v_visit - interval '15 minutes'
      from picked where w.id = picked.id
      returning w.id
    )
    select id into v_entry from offered limit 1;
    return v_entry;
  end if;

  select id into v_entry from waitlist_entries
  where status = 'waiting' and day = v_slot.day and not (p_slot = any(declined_slot_ids))
    and (time_pref = 'any' or (time_pref = 'morning' and v_slot.starts_at < '12:30')
         or (time_pref = 'afternoon' and v_slot.starts_at >= '12:30'))
  order by created_at
  for update skip locked limit 1;
  if v_entry is null then return null; end if;

  select waitlist_hold_minutes into v_hold from seasons where year = extract(year from v_slot.day)::int;
  update waitlist_entries set status = 'offered', open_call = false, offer_slot_id = p_slot, offer_token = gen_random_uuid(),
         offer_starts_at = v_start,
         offer_expires_at = least(v_start + make_interval(mins => v_hold), v_visit - interval '15 minutes')
  where id = v_entry;
  return v_entry;
end $$;

-- An open call that has ended (the time was taken, or it is too close to the visit): back on the waitlist.
-- The claim link still finds the entry, so it can say the time has gone and that they are still on the list.
create function close_open_calls() returns void
language plpgsql security definer set search_path = public as $$
begin
  update waitlist_entries w set status = 'waiting', offer_expires_at = null
  from slots sl
  where sl.id = w.offer_slot_id and w.status = 'offered' and w.open_call
    and (w.offer_expires_at < now() or sl.blocked or slot_taken(sl.id) >= sl.capacity);
end $$;

-- Every few minutes: as before, plus open calls. Ended open calls go back to waiting, and any free time on the day
-- or the next day that nobody has been offered (for example after families went back to waiting) goes out again.
create or replace function expire_waitlist_offers() returns setof uuid
language plpgsql security definer set search_path = public as $$
declare r record; v_next uuid; v_today date := (now() at time zone 'Europe/London')::date;
begin
  if not (is_admin() or is_server()) then raise exception 'NOT_ALLOWED'; end if;
  perform close_open_calls();
  for r in update waitlist_entries set status = 'expired'
           where status = 'offered' and not open_call and offer_expires_at < now()
           returning offer_slot_id loop
    v_next := offer_next_waitlist(r.offer_slot_id);
    if v_next is not null then return next v_next; end if;
  end loop;
  for r in select sl.id from slots sl
           where sl.day between v_today and v_today + 1 and not sl.blocked
             and slot_taken(sl.id) < sl.capacity
             and slot_starts(sl.day, sl.starts_at) > now() + interval '30 minutes'
             and exists (select 1 from waitlist_entries w where w.status = 'waiting' and w.day = sl.day)
             and not exists (select 1 from waitlist_entries w where w.offer_slot_id = sl.id and w.status = 'offered')
           order by sl.day, sl.starts_at loop
    v_next := offer_next_waitlist(r.id);
    if v_next is not null then return next v_next; end if;
  end loop;
end $$;

-- Claiming an open call: the first family gets the time; anyone after that is told it has gone (OFFER_TAKEN)
-- and stays on the waitlist. After a claim fills the time, the other families go back to waiting straight away.
create or replace function claim_waitlist_offer(p_token uuid)
returns table (reference text, manage_token uuid)
language plpgsql security definer set search_path = public as $$
declare w waitlist_entries; v_slot slots; v_house uuid; v_booking bookings; v_season int;
begin
  select * into w from waitlist_entries where offer_token = p_token for update;
  if w.id is not null and w.open_call and w.status = 'waiting' then raise exception 'OFFER_TAKEN'; end if;
  if w is null or w.status <> 'offered' or w.offer_expires_at < now() then raise exception 'OFFER_EXPIRED'; end if;
  select * into v_slot from slots where id = w.offer_slot_id for update;
  if v_slot.blocked or slot_starts(v_slot.day, v_slot.starts_at) <= now() then raise exception 'SLOT_UNAVAILABLE'; end if;
  -- An offer held for one family holds a place, but check the time was not filled some other way (for example by an admin)
  if slot_taken(v_slot.id, w.id) >= v_slot.capacity then
    if w.open_call then raise exception 'OFFER_TAKEN'; end if;
    raise exception 'SLOT_FULL';
  end if;
  v_season := extract(year from w.day)::int;

  select h.id into v_house from households h
  where (w.email is not null and h.email = w.email) or (w.phone is not null and h.phone_norm = norm_phone(w.phone))
  order by h.created_at limit 1;
  if v_house is not null and exists (select 1 from bookings b where b.household_id = v_house and b.season = v_season
                                     and b.status in ('pending_review', 'confirmed') and b.type = 'family') then
    raise exception 'ALREADY_BOOKED';
  end if;
  if v_house is null then
    insert into households (contact_name, email, phone, channels)
    values (w.contact_name, w.email, w.phone, w.channels) returning id into v_house;
  end if;

  insert into bookings (season, slot_id, household_id, status, reply, eligibility_confirmed, data_consent_at)
  values (v_season, w.offer_slot_id, v_house,
          case when exists (select 1 from flags f where f.active and (f.email = w.email or f.phone_norm = norm_phone(w.phone)))
               then 'pending_review'::booking_status else 'confirmed' end,
          'confirmed', true, w.created_at)  -- consent was given on the waitlist form
  returning * into v_booking;
  update waitlist_entries set status = 'claimed' where id = w.id;
  if w.open_call then perform close_open_calls(); end if;
  return query select v_booking.reference, v_booking.manage_token;
end $$;

-- The claim page also needs to know whether it was an open call, and whether that time has gone
drop function get_offer(uuid);
create function get_offer(p_token uuid)
returns table (status waitlist_status, day date, starts_at text, expires_at timestamptz, expired boolean, open_call boolean, gone boolean)
language sql stable security definer set search_path = public as $$
  select w.status, sl.day, to_char(sl.starts_at, 'HH24:MI'), w.offer_expires_at, w.offer_expires_at < now(), w.open_call,
         w.open_call and (w.status = 'waiting' or sl.blocked or slot_taken(sl.id) >= sl.capacity)
  from waitlist_entries w join slots sl on sl.id = w.offer_slot_id
  where w.offer_token = p_token
$$;

revoke execute on function get_offer(uuid), close_open_calls() from public;
grant execute on function get_offer(uuid) to anon, authenticated;
