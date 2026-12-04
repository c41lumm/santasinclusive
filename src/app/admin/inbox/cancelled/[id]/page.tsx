import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireStaff } from '@/lib/auth/staff';
import { cancelNotices, markNoticesRead, timeNow, type TimeFacts } from '@/lib/admin/cancel-notices';
import { db } from '@/lib/db';
import { dayName } from '@/lib/dates';
import { Bell } from '@/components/icons';
import { setNoticeArchived } from '../../actions';

export const metadata: Metadata = { title: 'Cancellation' };

const when = (t: string) => new Date(t).toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });

/** A cancelled visit, opened from the Inbox: who, when, and what has happened to the time since */
export default async function CancellationNotice({ params }: { params: Promise<{ id: string }> }) {
  const me = await requireStaff(['admin']);
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const [n] = await cancelNotices(id);
  if (!n) notFound();
  await markNoticesRead([id], me.name);
  const [slot] = await db()`
    select sl.id::text as slot_id, sl.day::text as day, sl.blocked, sl.capacity,
           (select count(*) from bookings o where o.slot_id = sl.id and o.status in ('pending_review', 'confirmed', 'attended', 'no_show'))::int as taken,
           (select w.contact_name from waitlist_entries w where w.offer_slot_id = sl.id and w.status = 'offered' and w.offer_expires_at > now() limit 1) as offered_to
    from bookings b join slots sl on sl.id = b.slot_id where b.id = ${id}::uuid` as (TimeFacts & { slot_id: string })[];
  const state = timeNow(slot, new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' }));

  return (
    <>
      <p style={{ marginBottom: 8 }}><Link href="/admin/inbox">← Inbox</Link></p>
      <div className="admin-head">
        <div>
          <p className="bell-new" style={{ margin: '0 0 6px' }}><Bell size={18} color="var(--red)" />Cancellation</p>
          <h1>{n.who} cancelled their visit</h1>
          <p>The visit was on <strong>{dayName(n.day)}, {n.t}</strong> ({n.reference}).<br />Cancelled {when(n.cancelled_at)}.</p>
        </div>
        <form action={setNoticeArchived.bind(null, id, !n.archived_at)}>
          <button type="submit" className="btn btn-outline btn-sm">{n.archived_at ? 'Move back to Inbox' : 'Archive'}</button>
        </form>
      </div>
      <section className="a-panel" aria-labelledby="now-h" style={{ maxWidth: 760 }}>
        <h2 id="now-h">That time now</h2>
        <p><span className={`tag tag-${state.tone}`}>{state.label}</span></p>
        {state.free ? <p>Nobody from the waitlist has it yet. You can give it to another family.</p> : null}
        <div className="btn-row">
          {state.free ? <Link className="btn btn-green btn-sm" href={`/admin/bookings/new?day=${n.day}&slot=${slot.slot_id}`}>Add a booking at this time</Link> : null}
          <Link className="btn btn-outline btn-sm" href={`/admin/bookings?day=${n.day}`}>Bookings that day</Link>
          <Link className="btn btn-outline btn-sm" href="/admin/cancellations">All cancellations</Link>
        </div>
      </section>
    </>
  );
}
