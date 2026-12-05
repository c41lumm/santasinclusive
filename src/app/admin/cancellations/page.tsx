import type { Metadata } from 'next';
import Link from 'next/link';
import { requireStaff } from '@/lib/auth/staff';
import { asStaff } from '@/lib/db';
import { dayName } from '@/lib/dates';
import { cancelNotices, timeNow } from '@/lib/admin/cancel-notices';
import { Bell } from '@/components/icons';
import { OneButton } from '../admin-action';
import { markCancellationsSeen } from './actions';

export const metadata: Metadata = { title: 'Cancellations' };

type Row = {
  id: string; reference: string; type: string | null; group_name: string | null; contact_name: string | null; visitor: string | null;
  cancelled_at: string; day: string; t: string; slot_id: string; blocked: boolean; capacity: number; taken: number; offered_to: string | null;
};

const when = (t: string) => new Date(t).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
const filters = [['upcoming', 'Upcoming visits'], ['all', 'All']] as const;

/** Visits that have been cancelled, newest first, and whether each time has been booked again */
export default async function Cancellations({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const me = await requireStaff(['admin', 'lead_elf']);
  const show = (await searchParams).show === 'all' ? 'all' : 'upcoming';
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const [rows] = await asStaff((sql) => [sql`
    select b.id, b.reference, b.type::text as type, b.group_name, h.contact_name,
           (select v.first_name from visitors v where v.booking_id = b.id and v.kind = 'visitor' order by v.created_at limit 1) as visitor,
           b.cancelled_at::text as cancelled_at, sl.day::text as day, to_char(sl.starts_at, 'HH24:MI') as t, sl.id as slot_id, sl.blocked, sl.capacity,
           (select count(*) from bookings o where o.slot_id = sl.id and o.status in ('pending_review', 'confirmed', 'attended', 'no_show'))::int as taken,
           (select w.contact_name from waitlist_entries w where w.offer_slot_id = sl.id and w.status = 'offered' and w.offer_expires_at > now() limit 1) as offered_to
    from bookings b join slots sl on sl.id = b.slot_id left join households h on h.id = b.household_id
    where b.status = 'cancelled' and (${show} = 'all' or sl.day >= ${today}::date)
    order by b.cancelled_at desc nulls last limit 300`]);
  // New: cancelled in the last two weeks and not yet opened in the Inbox or marked as seen here
  const fresh = new Set((await cancelNotices()).filter((n) => !n.read_at && !n.archived_at).map((n) => n.booking_id));
  const list = (rows as Row[]).map((r) => ({ ...r, state: timeNow(r, today), fresh: fresh.has(r.id) }));
  const week = list.filter((r) => r.cancelled_at && Date.now() - new Date(r.cancelled_at).getTime() < 7 * 864e5).length;
  // A time can be cancelled more than once; count each time once
  const freeTimes = new Set(list.filter((r) => r.state.free).map((r) => r.slot_id)).size;
  const rebooked = list.filter((r) => r.state.label === 'Booked again').length;

  return (
    <>
      <div className="admin-head">
        <div><h1>Cancellations</h1><p>Visits that families or the team have cancelled, newest first, and whether each time has been booked again.</p></div>
        {fresh.size ? <OneButton action={markCancellationsSeen} label={`Mark ${fresh.size} new as seen`} /> : null}
      </div>
      {fresh.size ? (
        <p className="notice" role="status" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Bell size={20} color="var(--red)" /><span><strong>{fresh.size} new {fresh.size === 1 ? 'cancellation' : 'cancellations'}</strong> since anyone last looked. They are marked with a bell below{me.role === 'admin' ? ', and are in the Inbox too' : ''}.</span>
        </p>
      ) : null}
      <section aria-label="Totals" className="a-stats">
        <div className="a-stat"><p className="label">Cancelled in the last 7 days</p><p className="value">{week}</p></div>
        <div className="a-stat"><p className="label">Times still free</p><p className="value" style={{ color: '#8a5a00' }}>{freeTimes}</p></div>
        <div className="a-stat"><p className="label">Booked again</p><p className="value" style={{ color: 'var(--green)' }}>{rebooked}</p></div>
      </section>
      <div className="a-chips" role="group" aria-label="Show" style={{ marginBottom: 16 }}>
        {filters.map(([k, l]) => <Link key={k} href={k === 'upcoming' ? '/admin/cancellations' : `/admin/cancellations?show=${k}`} className={`chip${show === k ? ' on' : ''}`} aria-current={show === k ? 'true' : undefined}>{l}</Link>)}
      </div>
      <section className="a-panel" aria-label="Cancelled visits">
        {list.length ? (
          <div style={{ overflowX: 'auto' }}>
            <table className="simple-table">
              <thead><tr><th scope="col">Cancelled</th><th scope="col">Visit was</th><th scope="col">Who</th><th scope="col">That time now</th></tr></thead>
              <tbody>
                {list.map((r) => (
                  <tr key={r.id}>
                    <td style={{ whiteSpace: 'nowrap' }}>{r.fresh ? <><span className="bell-new"><Bell size={16} color="var(--red)" />New</span><br /></> : null}
                      {r.cancelled_at ? when(r.cancelled_at) : <span className="muted">Not recorded</span>}</td>
                    <td style={{ whiteSpace: 'nowrap' }}><Link href={`/admin/bookings?day=${r.day}`}>{dayName(r.day)}, {r.t}</Link></td>
                    <td>{r.type === 'group' ? r.group_name ?? r.contact_name ?? 'Group' : r.visitor ?? r.contact_name ?? 'Not told us'}
                      {r.type === 'group' ? <span className="muted"> (group)</span> : null}<br /><span className="small">{r.reference}</span></td>
                    <td>
                      <span className={`tag tag-${r.state.tone}`}>{r.state.label}</span>
                      {r.state.free ? <> <Link className="small" href={`/admin/bookings/new?day=${r.day}&slot=${r.slot_id}`}>Add a booking</Link></> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="muted" style={{ margin: 0 }}>{show === 'upcoming' ? 'No upcoming visits have been cancelled.' : 'No visits have been cancelled.'}</p>}
        {list.length === 300 ? <p className="small">Showing the newest 300.</p> : null}
      </section>
    </>
  );
}
