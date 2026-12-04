import 'server-only';
import { isPlaceholderEmail } from '@/lib/auth/phone';
import { db } from '@/lib/db';
import { visitWhen } from '@/lib/dates';
import { send } from './send';
import { templates } from './templates';

/** How soon before a visit a cancellation counts as late */
const LATE_HOURS = 24;

/**
 * Tells every admin, by email and text, when a visit is cancelled less than 24 hours before it starts, so someone
 * can fill the time. Not sent to the admin who cancelled it. Never stops the cancellation: problems are only logged.
 */
export async function alertLateCancellation(bookingId: string, by: { userId: string; name: string } | null) {
  try {
    const sql = db();
    const [b] = await sql`
      select b.reference, b.type::text as type, b.group_name, h.contact_name, sl.day::text as day, sl.starts_at::text as starts_at,
             (select v.first_name from visitors v where v.booking_id = b.id and v.kind = 'visitor' order by v.created_at limit 1) as visitor,
             (select w.contact_name from waitlist_entries w where w.offer_slot_id = sl.id and w.status = 'offered' and w.offer_expires_at > now() limit 1) as offered_to,
             slot_starts(sl.day, sl.starts_at) > now() and slot_starts(sl.day, sl.starts_at) <= now() + make_interval(hours => ${LATE_HOURS}) as late
      from bookings b join slots sl on sl.id = b.slot_id left join households h on h.id = b.household_id
      where b.id = ${bookingId}::uuid and b.status = 'cancelled'` as {
      reference: string; type: string | null; group_name: string | null; contact_name: string | null; day: string; starts_at: string;
      visitor: string | null; offered_to: string | null; late: boolean;
    }[];
    if (!b?.late) return;
    const admins = await sql`
      select s.user_id::text as user_id, u.email::text as email, s.phone
      from staff s left join neon_auth."user" u on u.id = s.user_id
      where s.role = 'admin'` as { user_id: string; email: string | null; phone: string | null }[];
    const message = templates.lateCancelAlert({
      name: b.type === 'group' ? b.group_name ?? b.contact_name ?? 'A group' : b.visitor ?? b.contact_name ?? 'A family',
      when: visitWhen(b.day, b.starts_at), reference: b.reference, day: b.day,
      cancelledBy: by ? by.name : 'the family',
      whatNext: b.offered_to
        ? `It has been offered to ${b.offered_to} from the waitlist.`
        : 'Nobody on the waitlist could take it, so it is free to book.',
    });
    for (const a of admins) {
      if (a.user_id === by?.userId) continue;
      const email = a.email && !isPlaceholderEmail(a.email) ? a.email : null;
      const channels = [...(email ? ['email' as const] : []), ...(a.phone ? ['sms' as const] : [])];
      if (channels.length) await send({ email, phone: a.phone, channels }, message, { template: 'lateCancelAlert' });
    }
  } catch (e) {
    console.error('Late cancellation alert failed', e);
  }
}
