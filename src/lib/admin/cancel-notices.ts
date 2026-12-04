import 'server-only';
import { db } from '@/lib/db';

/**
 * A cancelled visit shown in the admin Inbox with a bell. Read and archived are kept in inbox_state under the key
 * "cancel:<booking id>", next to the received emails. Only upcoming visits cancelled in the last 14 days are shown:
 * older ones are on the Cancellations page.
 */
export type CancelNotice = {
  booking_id: string; reference: string; who: string; day: string; t: string; cancelled_at: string;
  read_at: string | null; read_by: string | null; archived_at: string | null;
};

export const noticeKey = (bookingId: string) => `cancel:${bookingId}`;

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });

/** Recent cancellations of upcoming visits, newest first, or one booking's if given */
export async function cancelNotices(bookingId?: string): Promise<CancelNotice[]> {
  return await db()`
    select b.id::text as booking_id, b.reference,
           case when b.type = 'group' then coalesce(b.group_name, h.contact_name, 'A group')
                else coalesce((select v.first_name from visitors v where v.booking_id = b.id and v.kind = 'visitor' order by v.created_at limit 1),
                              h.contact_name, 'A family') end as who,
           sl.day::text as day, to_char(sl.starts_at, 'HH24:MI') as t, b.cancelled_at::text as cancelled_at,
           s.read_at::text as read_at, s.read_by, s.archived_at::text as archived_at
    from bookings b join slots sl on sl.id = b.slot_id left join households h on h.id = b.household_id
    left join inbox_state s on s.email_id = 'cancel:' || b.id::text
    where b.status = 'cancelled' and b.cancelled_at is not null
      and (case when ${bookingId ?? null}::uuid is null
                then b.cancelled_at > now() - interval '14 days' and sl.day >= ${today()}::date
                else b.id = ${bookingId ?? null}::uuid end)
    order by b.cancelled_at desc` as CancelNotice[];
}

/** How many cancellations nobody has opened yet, for the bell in the menu */
export async function unreadCancellations(): Promise<number> {
  const [r] = await db()`
    select count(*)::int as n from bookings b join slots sl on sl.id = b.slot_id
    left join inbox_state s on s.email_id = 'cancel:' || b.id::text
    where b.status = 'cancelled' and b.cancelled_at > now() - interval '14 days' and sl.day >= ${today()}::date
      and s.read_at is null and s.archived_at is null` as { n: number }[];
  return r?.n ?? 0;
}

export async function markNoticesRead(bookingIds: string[], by: string) {
  if (!bookingIds.length) return;
  await db()`insert into inbox_state (email_id, read_at, read_by)
             select 'cancel:' || x, now(), ${by} from unnest(${bookingIds}::text[]) as x
             on conflict (email_id) do update set read_at = coalesce(inbox_state.read_at, now()), read_by = coalesce(inbox_state.read_by, ${by})`;
}

export type TimeFacts = { day: string; blocked: boolean; capacity: number; taken: number; offered_to: string | null };

/** What a cancelled time looks like now: booked again, held for the waitlist, blocked, or still free */
export function timeNow(r: TimeFacts, today: string): { label: string; tone: string; free: boolean } {
  if (r.taken >= r.capacity) return { label: 'Booked again', tone: 'green', free: false };
  if (r.day < today) return { label: 'Not booked again', tone: 'grey', free: false };
  if (r.offered_to) return { label: `Offered to ${r.offered_to} from the waitlist`, tone: 'grey', free: false };
  if (r.blocked) return { label: 'Blocked', tone: 'grey', free: false };
  const left = r.capacity - r.taken;
  return { label: r.capacity > 1 ? `${left} of ${r.capacity} places free` : 'Free to book', tone: 'amber', free: true };
}
