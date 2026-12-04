import 'server-only';
import { asStaff, db } from '@/lib/db';
import { visitWhen } from '@/lib/dates';
import type { Visit } from '@/lib/notify/templates';

/** All reads here run as the signed-in staff member, so the database's row level security applies. */

export type SeasonInfo = { year: number; first_day: string; last_day: string; booking_open: boolean;
  visit_minutes: number; gap_minutes: number; families_per_slot: number; siblings_get_gift: boolean };
export async function adminSeason(): Promise<SeasonInfo | null> {
  const [rows] = await asStaff((sql) => [sql`
    select year, first_day::text as first_day, last_day::text as last_day, booking_open, visit_minutes, gap_minutes,
           families_per_slot, siblings_get_gift
    from seasons where last_day >= (now() at time zone 'Europe/London')::date - 60 order by year limit 1`]);
  return (rows[0] as SeasonInfo | undefined) ?? null;
}

export type OpeningDay = { day: string; opens_at: string; closes_at: string; closed: boolean; times: number; booked: number };
export async function openingDays(year: number): Promise<OpeningDay[]> {
  const [rows] = await asStaff((sql) => [sql`
    select od.day::text as day, to_char(od.opens_at, 'HH24:MI') as opens_at, to_char(od.closes_at, 'HH24:MI') as closes_at, od.closed,
           (select count(*)::int from slots sl where sl.day = od.day and not sl.blocked) as times,
           (select count(*)::int from bookings b join slots sl on sl.id = b.slot_id where sl.day = od.day and b.status in ('pending_review', 'confirmed')) as booked
    from opening_days od where extract(year from od.day)::int = ${year} order by od.day`]);
  return rows as OpeningDay[];
}

export type DayVisitor = {
  name: string; kind: 'visitor' | 'sibling'; age: number | null; communication: string[]; mobility: string[]; sensory: string[];
  loves: string | null; dislikes: string | null; calming: string | null; meet: string | null; gift: string | null;
  condition: string | null; medical: string | null; other: string | null;
};
export type DayRow = {
  slot_id: string; t: string; ends: string; blocked: boolean; offered_to: string | null;
  id: string | null; reference: string | null; status: string | null; reply: string | null; stage: string | null;
  details_complete: boolean | null; asked_to_confirm: boolean | null; type: string | null; group_name: string | null; group_staff: number | null;
  group_size: number | null; group_age_range: string | null; group_notes: string | null; group_phone: string | null;
  contact_name: string | null; email: string | null; phone: string | null; channels: string[] | null; visitors: DayVisitor[] | null;
};
/** One row per booking, plus one per free time or break, in time order */
export async function dayRows(day: string): Promise<DayRow[]> {
  const [rows] = await asStaff((sql) => [sql`
    select sl.id as slot_id, to_char(sl.starts_at, 'HH24:MI') as t, to_char(sl.ends_at, 'HH24:MI') as ends, sl.blocked,
           (select w.contact_name from waitlist_entries w where w.offer_slot_id = sl.id and w.status = 'offered'
              and w.offer_expires_at > now() limit 1) as offered_to,
           b.id, b.reference, b.status::text as status, b.reply::text as reply, b.stage::text as stage, b.details_complete, b.reminder_48h_at is not null as asked_to_confirm,
           b.type::text as type, b.group_name, b.group_staff, b.group_size, b.group_age_range, b.group_notes, b.group_phone,
           h.contact_name, h.email::text as email, h.phone, h.channels::text[] as channels,
           (select json_agg(json_build_object(
              'name', v.first_name, 'kind', v.kind, 'age', v.age, 'communication', v.communication, 'mobility', v.mobility,
              'sensory', v.sensory, 'loves', v.loves, 'dislikes', v.dislikes, 'calming', v.calming, 'meet', v.meet_preference,
              'gift', v.gift_ideas, 'condition', vs.condition, 'medical', vs.medical, 'other', vs.other_requirements)
              order by v.kind, v.created_at)
            from visitors v left join visitor_sensitive vs on vs.visitor_id = v.id where v.booking_id = b.id) as visitors
    from slots sl
    left join bookings b on b.slot_id = sl.id and b.status in ('pending_review', 'confirmed', 'attended', 'no_show')
    left join households h on h.id = b.household_id
    where sl.day = ${day}::date
    order by sl.starts_at, b.created_at`]);
  return rows as DayRow[];
}

/**
 * Who to message about a booking, with the details for the message. Reads the contact details and private link
 * with the server's own connection, so only call it after requireStaff().
 */
export async function contactForBooking(bookingId: string) {
  const [row] = await db()`
    select b.id, b.reference, b.manage_token, sl.day::text as day, sl.starts_at::text as starts_at,
           h.email::text as email, h.phone, h.channels::text[] as channels,
           (select v.first_name from visitors v where v.booking_id = b.id and v.kind = 'visitor' order by v.created_at limit 1) as first_name
    from bookings b join slots sl on sl.id = b.slot_id left join households h on h.id = b.household_id
    where b.id = ${bookingId}::uuid` as {
    id: string; reference: string; manage_token: string; day: string; starts_at: string;
    email: string | null; phone: string | null; channels: string[] | null; first_name: string | null;
  }[];
  if (!row) return null;
  const visit: Visit = { name: row.first_name ?? 'your visitor', when: visitWhen(row.day, row.starts_at), token: row.manage_token, reference: row.reference };
  return { bookingId: row.id, visit, email: row.email, phone: row.phone, channels: (row.channels ?? []) as ('email' | 'sms')[] };
}

export const isUuid = (s: string | undefined | null): s is string =>
  !!s && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

export type AdminSlot = { slot_id: string; t: string; ends: string; blocked: boolean; capacity: number; taken: number };
/** Every time on a day with how many places are taken (bookings and held waitlist offers) */
export async function daySlots(day: string): Promise<AdminSlot[]> {
  const [rows] = await asStaff((sql) => [sql`
    select sl.id as slot_id, to_char(sl.starts_at, 'HH24:MI') as t, to_char(sl.ends_at, 'HH24:MI') as ends, sl.blocked, sl.capacity,
           ((select count(*) from bookings b where b.slot_id = sl.id and b.status in ('pending_review', 'confirmed'))
            + (select count(*) from waitlist_entries w where w.offer_slot_id = sl.id and w.status = 'offered' and w.offer_expires_at > now()))::int as taken
    from slots sl where sl.day = ${day}::date order by sl.starts_at`]);
  return rows as AdminSlot[];
}

/** One booking's day, time and name, for page headings */
export async function bookingSummary(id: string) {
  const [rows] = await asStaff((sql) => [sql`
    select b.id, b.status::text as status, sl.day::text as day, to_char(sl.starts_at, 'HH24:MI') as t, h.contact_name,
           (select string_agg(v.first_name, ' and ') from visitors v where v.booking_id = b.id and v.kind = 'visitor') as names
    from bookings b join slots sl on sl.id = b.slot_id left join households h on h.id = b.household_id where b.id = ${id}::uuid`]);
  return (rows[0] as { id: string; status: string; day: string; t: string; contact_name: string | null; names: string | null } | undefined) ?? null;
}

export type SearchHit = {
  id: string; reference: string; status: string; type: string; day: string; t: string; group_name: string | null;
  contact_name: string | null; email: string | null; phone: string | null; names: string | null;
};
/** Mobile numbers are stored as 447…, so a search typed as 07… is matched the same way */
export function phoneDigits(q: string) {
  const d = q.replace(/\D/g, '');
  if (d.length < 4 || /[a-z@]/i.test(q)) return null;
  return d.startsWith('0') ? `44${d.slice(1)}` : d;
}
/** Bookings this season whose visitor, contact or group name, email, mobile or reference contains the search */
export async function searchBookings(q: string, year: number): Promise<SearchHit[]> {
  const like = `%${q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const digits = phoneDigits(q);
  const [rows] = await asStaff((sql) => [sql`
    select b.id, b.reference, b.status::text as status, b.type::text as type, sl.day::text as day, to_char(sl.starts_at, 'HH24:MI') as t,
           b.group_name, h.contact_name, h.email::text as email, h.phone,
           (select string_agg(v.first_name, ', ' order by v.kind, v.created_at) from visitors v where v.booking_id = b.id) as names
    from bookings b join slots sl on sl.id = b.slot_id left join households h on h.id = b.household_id
    where b.season = ${year} and (
      h.contact_name ilike ${like} or h.email::text ilike ${like} or b.group_name ilike ${like} or b.reference ilike ${like}
      or exists (select 1 from visitors v where v.booking_id = b.id and v.first_name ilike ${like})
      or (${digits}::text is not null and h.phone_norm like '%' || ${digits}::text || '%'))
    order by b.status = 'cancelled', sl.day, sl.starts_at
    limit 50`]);
  return rows as SearchHit[];
}

/**
 * Upcoming confirmed bookings whose family has not told us about their visitor, for the "remind everyone" button.
 * Leaves out bookings made in the last day (they have just had their confirmation) and families reminded about
 * their details in the last 3 days, so pressing the button twice does not send twice.
 */
export async function missingDetailsDue() {
  const rows = await db()`
    select b.id, h.email is not null as has_email, h.phone is not null as has_phone
    from bookings b join slots sl on sl.id = b.slot_id join households h on h.id = b.household_id
    where b.status = 'confirmed' and not b.details_complete
      and sl.day >= (now() at time zone 'Europe/London')::date
      and b.created_at < now() - interval '1 day'
      and not exists (select 1 from messages m where m.booking_id = b.id and m.status = 'sent'
                      and m.template in ('missingDetails', 'admin:details') and m.created_at > now() - interval '3 days')
    order by sl.day, sl.starts_at` as { id: string; has_email: boolean; has_phone: boolean }[];
  return {
    ids: rows.filter((r) => r.has_email || r.has_phone).map((r) => r.id),
    byEmail: rows.filter((r) => r.has_email).length,
    byText: rows.filter((r) => !r.has_email && r.has_phone).length,
    unreachable: rows.filter((r) => !r.has_email && !r.has_phone).length,
  };
}

/** Free (not booked, not blocked, not held for the waitlist) times on each open day from `from` on, for "Block free times" */
export async function freeTimesFrom(from: string) {
  return await db()`
    select sl.day::text as day, count(*)::int as free
    from slots sl join opening_days od on od.day = sl.day
    where sl.day >= ${from}::date and not od.closed and not sl.blocked
      and not exists (select 1 from bookings b where b.slot_id = sl.id and b.status in ('pending_review', 'confirmed'))
      and not exists (select 1 from waitlist_entries w where w.offer_slot_id = sl.id and w.status = 'offered' and w.offer_expires_at > now())
    group by sl.day order by sl.day` as { day: string; free: number }[];
}

/**
 * Upcoming confirmed bookings with an email but no mobile, for the "Ask for mobile numbers" button. Leaves out
 * groups that gave a phone number for the day, bookings made in the last day, and families asked in the last 3 days.
 */
export async function missingMobileDue() {
  const rows = await db()`
    select b.id
    from bookings b join slots sl on sl.id = b.slot_id join households h on h.id = b.household_id
    where b.status = 'confirmed' and h.phone is null and h.email is not null
      and not (b.type = 'group' and b.group_phone is not null)
      and sl.day >= (now() at time zone 'Europe/London')::date
      and b.created_at < now() - interval '1 day'
      and not exists (select 1 from messages m where m.booking_id = b.id and m.status = 'sent'
                      and m.template = 'addMobile' and m.created_at > now() - interval '3 days')
    order by sl.day, sl.starts_at` as { id: string }[];
  return rows.map((r) => r.id);
}
