import type { Metadata } from 'next';
import Link from 'next/link';
import { requireStaff } from '@/lib/auth/staff';
import { inbox, parseAddress, type InboxItem } from '@/lib/admin/inbox';
import { cancelNotices, type CancelNotice } from '@/lib/admin/cancel-notices';
import { dayName } from '@/lib/dates';
import { Bell } from '@/components/icons';

export const metadata: Metadata = { title: 'Inbox' };

const when = (t: string) => {
  const d = new Date(t);
  const today = new Date().toLocaleDateString('en-GB', { timeZone: 'Europe/London' }) === d.toLocaleDateString('en-GB', { timeZone: 'Europe/London' });
  return today ? d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' })
    : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Europe/London' });
};
const tabs = [['todo', 'Inbox'], ['unreplied', 'Not replied'], ['archived', 'Archived']] as const;

/** Emails sent to the grotto's own addresses, such as families replying to booking emails */
export default async function Inbox({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  await requireStaff(['admin']);
  const asked = (await searchParams).show;
  const show = tabs.some(([k]) => k === asked) ? asked! : 'todo';
  let all: InboxItem[] = [];
  let problem = '';
  let notices: CancelNotice[] = [];
  [all, notices] = await Promise.all([inbox().catch((e) => { problem = String(e); return []; }), cancelNotices()]);
  // Emails and cancellations together, newest first. Cancellations have nothing to reply to, so stay out of "Not replied".
  type Row = { kind: 'email'; at: string; e: InboxItem } | { kind: 'cancel'; at: string; n: CancelNotice };
  const rows: Row[] = [
    ...all.filter((e) => (show === 'archived' ? e.archived_at : !e.archived_at && (show !== 'unreplied' || !e.replied_at)))
      .map((e) => ({ kind: 'email' as const, at: e.created_at, e })),
    ...(show === 'unreplied' ? [] : notices.filter((n) => (show === 'archived' ? n.archived_at : !n.archived_at))
      .map((n) => ({ kind: 'cancel' as const, at: n.cancelled_at, n }))),
  ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  const unread = all.filter((e) => !e.read_at && !e.archived_at).length + notices.filter((n) => !n.read_at && !n.archived_at).length;

  return (
    <>
      <div className="admin-head">
        <div><h1>Inbox</h1><p>Emails sent to the grotto, such as families replying to their booking emails, and visits cancelled in the last two weeks.{unread ? ` ${unread} unread.` : ''}</p></div>
      </div>
      <div className="a-chips" role="group" aria-label="Show" style={{ marginBottom: 16 }}>
        {tabs.map(([k, l]) => <Link key={k} href={k === 'todo' ? '/admin/inbox' : `/admin/inbox?show=${k}`} className={`chip${show === k ? ' on' : ''}`} aria-current={show === k ? 'true' : undefined}>{l}</Link>)}
      </div>
      {problem ? <p className="notice" role="alert">Could not reach Resend to fetch emails: {problem}</p> : null}
      <section className="a-table" aria-label="Emails">
        {rows.length ? rows.map((row) => {
          if (row.kind === 'cancel') {
            const n = row.n;
            return (
              <Link key={n.booking_id} href={`/admin/inbox/cancelled/${n.booking_id}`} className={`a-mail cancel${n.read_at ? '' : ' unread'}`}>
                <span className="who">{!n.read_at ? <span className="dot" aria-label="Unread" /> : null}<Bell size={18} color="var(--red)" /> Cancellation</span>
                <span className="subj">{n.who} cancelled their visit on {dayName(n.day)}, {n.t}<span className="muted"> · {n.reference}</span></span>
                <span className="state" />
                <span className="when">{when(n.cancelled_at)}</span>
              </Link>
            );
          }
          const e = row.e;
          const from = parseAddress(e.from);
          return (
            <Link key={e.id} href={`/admin/inbox/${e.id}`} className={`a-mail${e.read_at ? '' : ' unread'}`}>
              <span className="who">{!e.read_at ? <span className="dot" aria-label="Unread" /> : null}{from.name || from.address}</span>
              <span className="subj">{e.subject}{e.attachments ? <span className="muted"> · {e.attachments} attachment{e.attachments > 1 ? 's' : ''}</span> : null}
                <span className="muted to"> to {e.to.map((t) => parseAddress(t).address.split('@')[0]).join(', ')}@</span></span>
              <span className="state">{e.replied_at ? <span className="tag tag-green">Replied</span> : null}</span>
              <span className="when">{when(e.created_at)}</span>
            </Link>
          );
        }) : <p style={{ padding: 18, margin: 0 }} className="muted">{show === 'archived' ? 'Nothing archived.' : show === 'unreplied' ? 'Everything has a reply.' : 'No emails yet.'}</p>}
      </section>
    </>
  );
}
