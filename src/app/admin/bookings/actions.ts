'use server';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { requireStaff } from '@/lib/auth/staff';
import { asStaff, db } from '@/lib/db';
import { contactForBooking, daySlots, isUuid, missingDetailsDue, missingMobileDue } from '@/lib/admin/data';
import { send } from '@/lib/notify/send';
import { templates } from '@/lib/notify/templates';
import { alertLateCancellation } from '@/lib/notify/late-cancel-alert';
import { checkBooking, contactEditSchema } from '@/lib/booking-schema';
import { bookingInputFromForm } from '@/lib/booking-form-data';
import { visitWhen } from '@/lib/dates';
import { groupBookingSchema } from '@/lib/form-schemas';
import { all, dbCode, messages, problem, text, zodErrors, type FormState } from '@/lib/forms';

/** The messages staff can send from the bookings page, from the same templates as the automatic ones */
const adminTemplates = {
  reminder: templates.reminder7d,
  confirm: templates.confirm48h,
  details: templates.missingDetails,
  late: () => templates.runningLate(),
} as const;
export type AdminTemplate = keyof typeof adminTemplates;

/** Send a message to one family or every family on a day, by the channels chosen */
export async function sendMessages(ids: string[], _prev: FormState, fd: FormData): Promise<FormState> {
  await requireStaff(['admin', 'lead_elf']);
  const template = text(fd, 'template') as AdminTemplate;
  const channels = all(fd, 'channels').filter((c): c is 'email' | 'sms' => c === 'email' || c === 'sms');
  if (!(template in adminTemplates)) return problem('Please choose a message');
  if (!channels.length) return problem('Please choose email, text or both');
  let sent = 0, skipped = 0;
  for (const id of ids.filter(isUuid)) {
    const c = await contactForBooking(id);
    if (!c) continue;
    const usable = channels.filter((ch) => (ch === 'email' ? c.email : c.phone));
    if (!usable.length) { skipped++; continue; }
    const results = await send({ email: c.email, phone: c.phone, channels: usable }, adminTemplates[template](c.visit),
      { booking_id: c.bookingId, template: `admin:${template}` });
    if (results.some((r) => r.ok)) sent++; else skipped++;
  }
  revalidatePath('/admin/messages');
  const via = channels.map((c) => (c === 'sms' ? 'text' : 'email')).join(' and ');
  return { done: `Sent to ${sent} ${sent === 1 ? 'family' : 'families'} by ${via}.${skipped ? ` ${skipped} could not be sent (no ${via} on file, or sending failed: see Messages).` : ''}` };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends "Tell Santa about your visitor" to every upcoming family who has not filled in their details: by email,
 * or by text when there is no email. Who gets it is worked out again here, not taken from the page.
 */
export async function remindMissingDetails(_prev: FormState, _fd: FormData): Promise<FormState> {
  await requireStaff(['admin']);
  const { ids } = await missingDetailsDue();
  let sent = 0, failed = 0;
  for (const id of ids.slice(0, 200)) {
    const c = await contactForBooking(id);
    if (!c) continue;
    const channels: ('email' | 'sms')[] = c.email ? ['email'] : c.phone ? ['sms'] : [];
    if (!channels.length) continue;
    const results = await send({ email: c.email, phone: c.phone, channels }, templates.missingDetails(c.visit),
      { booking_id: c.bookingId, template: 'admin:details' });
    if (results.some((r) => r.ok)) sent++; else failed++;
    await pause(250); // stay inside Resend's sending limit
  }
  revalidatePath('/admin/bookings');
  revalidatePath('/admin/messages');
  if (!ids.length) return { done: 'Nobody to remind right now.' };
  const more = ids.length > 200 ? ' There are more: press again.' : '';
  return failed
    ? { errors: [{ message: `Sent to ${sent} ${sent === 1 ? 'family' : 'families'}. ${failed} did not send: see Messages for why.${more}` }] }
    : { done: `Sent to ${sent} ${sent === 1 ? 'family' : 'families'}.${more}` };
}

/**
 * Blocks every time nobody has booked on the given days, so families can no longer book them. The times are added
 * to each day's own breaks (copying the every-day breaks first), so they show as blocked on Visit times and can be
 * opened again there. All or nothing: if a family books one of the times meanwhile, nothing changes.
 */
export async function blockFreeTimes(days: string[], _prev: FormState, _fd: FormData): Promise<FormState> {
  await requireStaff(['admin']);
  const list = days.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (!list.length) return problem('There are no days to block.');
  let blocked = 0;
  try {
    const [, , added] = await asStaff((sql) => [
      // Days using the every-day breaks get their own copy, so blocking extra times there keeps the usual breaks
      sql`insert into blocked_times (day, starts_at, reason)
          select od.day, bt.starts_at, bt.reason from opening_days od cross join blocked_times bt
          where od.day = any(${list}::date[]) and not od.closed and not od.own_breaks and bt.day is null
          on conflict (day, starts_at) do nothing`,
      sql`update opening_days set own_breaks = true where day = any(${list}::date[]) and not closed and not own_breaks`,
      sql`insert into blocked_times (day, starts_at, reason)
          select sl.day, sl.starts_at, 'Not booked' from slots sl join opening_days od on od.day = sl.day
          where sl.day = any(${list}::date[]) and not od.closed and not sl.blocked
            and not exists (select 1 from bookings b where b.slot_id = sl.id and b.status in ('pending_review', 'confirmed'))
            and not exists (select 1 from waitlist_entries w where w.offer_slot_id = sl.id and w.status = 'offered' and w.offer_expires_at > now())
          on conflict (day, starts_at) do nothing
          returning starts_at`,
      sql`select regenerate_slots(d) from unnest(${list}::date[]) as d`,
    ]);
    blocked = (added as unknown[]).length;
  } catch (e) {
    if (String(e).includes('BOOKINGS_AFFECTED')) return problem('Nothing was blocked: a family has just booked one of these times. Please try again.');
    return problem('Nothing was blocked. Please try again.');
  }
  revalidatePath('/admin', 'layout');
  revalidatePath('/', 'layout');
  return { done: blocked ? `Blocked ${blocked} free ${blocked === 1 ? 'time' : 'times'}. Open any again on Visit times.` : 'There were no free times to block.' };
}

/** Emails every upcoming family who gave no mobile, asking them to add one so we can reach them on the day */
export async function askForMobiles(_prev: FormState, _fd: FormData): Promise<FormState> {
  await requireStaff(['admin']);
  const ids = await missingMobileDue();
  let sent = 0, failed = 0;
  for (const id of ids.slice(0, 250)) {
    const c = await contactForBooking(id);
    if (!c?.email || c.phone) continue;
    const results = await send({ email: c.email, channels: ['email'] }, templates.addMobile(c.visit), { booking_id: c.bookingId, template: 'addMobile' });
    if (results.some((r) => r.ok)) sent++; else failed++;
    await pause(250); // stay inside Resend's sending limit
  }
  revalidatePath('/admin/bookings');
  revalidatePath('/admin/messages');
  if (!ids.length) return { done: 'Nobody to ask right now.' };
  const more = ids.length > 250 ? ' There are more: press again.' : '';
  return failed
    ? { errors: [{ message: `Sent to ${sent} ${sent === 1 ? 'family' : 'families'}. ${failed} did not send: see Messages for why.${more}` }] }
    : { done: `Sent to ${sent} ${sent === 1 ? 'family' : 'families'}.${more}` };
}

export async function markArrived(id: string) {
  await requireStaff(['admin', 'lead_elf']);
  if (!isUuid(id)) return;
  await asStaff((sql) => [sql`select set_visit_stage(${id}::uuid, 'arrived')`]);
  revalidatePath('/admin/bookings');
}

export async function cancelBooking(id: string, day: string) {
  const me = await requireStaff(['admin', 'lead_elf']);
  if (!isUuid(id)) return;
  const c = await contactForBooking(id); // before cancelling, for the time in the message
  await asStaff((sql) => [sql`select admin_cancel_booking(${id}::uuid)`]);
  if (c) await send({ email: c.email, phone: c.phone, channels: c.channels }, templates.cancelled(c.visit), { booking_id: id, template: 'cancelled' });
  await alertLateCancellation(id, { userId: me.userId, name: me.name });
  revalidatePath('/admin/bookings');
  redirect(`/admin/bookings?day=${day}`);
}

/** Confirm a booking that was held for review, and send the family their confirmation */
export async function confirmBooking(id: string) {
  await requireStaff(['admin']);
  if (!isUuid(id)) return;
  await asStaff((sql) => [sql`select admin_confirm_booking(${id}::uuid)`]);
  const c = await contactForBooking(id);
  if (c) await send({ email: c.email, phone: c.phone, channels: c.channels }, templates.confirmation(c.visit), { booking_id: id, template: 'confirmation' });
  revalidatePath('/admin/bookings');
}

export async function moveBooking(id: string, slotId: string, day: string, _prev: FormState, _fd: FormData): Promise<FormState> {
  await requireStaff(['admin', 'lead_elf']);
  if (!isUuid(id) || !isUuid(slotId)) return problem(messages.NOT_FOUND);
  try {
    await asStaff((sql) => [sql`select admin_move_booking(${id}::uuid, ${slotId}::uuid)`]);
  } catch (e) {
    return problem(messages[dbCode(e)]);
  }
  const c = await contactForBooking(id);
  if (c) await send({ email: c.email, phone: c.phone, channels: c.channels }, templates.moved(c.visit), { booking_id: id, template: 'moved' });
  revalidatePath('/admin/bookings');
  redirect(`/admin/bookings?day=${day}&sel=${id}`);
}

/** "Add booking", for example for a family who phones. Unlike the public form, staff see why it failed. */
export async function addBooking(_prev: FormState, fd: FormData): Promise<FormState> {
  await requireStaff(['admin', 'lead_elf']);
  const parsed = checkBooking(bookingInputFromForm(fd));
  if (!parsed.success) return zodErrors(parsed.error);
  const b = parsed.data;
  const sql = db();
  let made: { reference: string; manage_token: string; status: string };
  try {
    [made] = await sql`select * from create_booking(${JSON.stringify(b)}::jsonb)` as (typeof made)[];
  } catch (e) {
    const code = dbCode(e);
    if (code === 'ALREADY_BOOKED') return problem('This family already has a visit (matched on email or mobile). Find it on the Bookings page, or check Checks for duplicates.');
    if (code === 'BOOKING_CLOSED') return problem('Booking is closed for this season. Open it on the Visit times page first.');
    return problem(messages[code]);
  }
  const [row] = await sql`
    select b.id, sl.day::text as day, sl.starts_at::text as starts_at from bookings b join slots sl on sl.id = b.slot_id
    where b.reference = ${made.reference}` as { id: string; day: string; starts_at: string }[];
  const name = b.visitors.find((v) => v.kind === 'visitor')!.first_name;
  const visit = { name, when: visitWhen(row.day, row.starts_at), token: made.manage_token, reference: made.reference };
  const template = made.status === 'pending_review' ? 'pendingReview' : 'confirmation';
  await send({ email: b.email, phone: b.phone, channels: b.channels }, templates[template](visit), { booking_id: row.id, template });
  revalidatePath('/admin/bookings');
  redirect(`/admin/bookings?day=${row.day}&sel=${row.id}`);
}

/**
 * Changes who to contact about a booking and how. Optionally sends the booking confirmation again, so a new or
 * corrected address gets their links.
 */
export async function updateContact(id: string, _prev: FormState, fd: FormData): Promise<FormState> {
  await requireStaff(['admin', 'lead_elf']);
  if (!isUuid(id)) return problem('That booking could not be found.');
  const parsed = contactEditSchema.safeParse({
    contact_name: text(fd, 'contact_name'), email: text(fd, 'email'), phone: text(fd, 'phone'), channels: all(fd, 'channels'),
  });
  if (!parsed.success) return zodErrors(parsed.error);
  const c = parsed.data;
  const sql = db();
  const [b] = await sql`select household_id from bookings where id = ${id}::uuid` as { household_id: string | null }[];
  if (!b?.household_id) return problem('This booking no longer has contact details to change.');
  await sql`update households set contact_name = ${c.contact_name}, email = ${c.email ?? null}, phone = ${c.phone ?? null},
            channels = ${c.channels}::channel[] where id = ${b.household_id}::uuid`;
  revalidatePath('/admin/bookings');
  if (fd.get('send_confirmation') === 'on') {
    const to = await contactForBooking(id);
    if (to) {
      const sent = await send({ email: to.email, phone: to.phone, channels: to.channels }, templates.confirmation(to.visit), { booking_id: id, template: 'confirmation' });
      revalidatePath('/admin/messages');
      if (!sent.some((r) => r.ok)) return { done: 'Saved. The booking confirmation did not send: see Messages for why.' };
      return { done: 'Saved, and their booking confirmation was sent to the new details.' };
    }
  }
  return { done: 'Saved.' };
}

/**
 * Books a school or group onto a time, and the next free times straight after it if they need longer. Every time is
 * checked before anything is saved, so a group is never half booked. Optionally emails the group a confirmation.
 */
export async function addGroupBooking(day: string, slotId: string, enquiryId: string | null, _prev: FormState, fd: FormData): Promise<FormState> {
  await requireStaff(['admin', 'lead_elf']);
  const parsed = groupBookingSchema.safeParse({
    group_name: text(fd, 'group_name'), contact_name: text(fd, 'contact_name'), email: text(fd, 'email'), phone: text(fd, 'phone'),
    group_size: text(fd, 'group_size'), group_staff: text(fd, 'group_staff'), age_range: text(fd, 'age_range'), notes: text(fd, 'notes'),
    times: text(fd, 'times') ?? '1', send_email: fd.get('send_email') === 'on',
  });
  if (!parsed.success) return zodErrors(parsed.error);
  const g = parsed.data;
  const slots = await daySlots(day);
  const start = slots.findIndex((s) => s.slot_id === slotId);
  if (start < 0) return problem('That time could not be found. Please choose it again.');
  const run = slots.slice(start, start + g.times);
  const free = run.findIndex((s) => s.blocked || s.taken >= s.capacity);
  if (run.length < g.times || free >= 0) {
    const n = free >= 0 ? free : run.length;
    return problem(`Only ${n} free ${n === 1 ? 'time' : 'times'} in a row from ${slots[start].t}. Choose fewer times, or another start time.`, 'times');
  }
  let made: { booking_id: string; reference: string; day: string; starts_at: string }[];
  try {
    [made] = await asStaff((sql) => [sql`
      select booking_id, reference, day::text as day, to_char(starts_at, 'HH24:MI') as starts_at from admin_add_group_booking(${JSON.stringify({
        slot_ids: run.map((s) => s.slot_id), group_name: g.group_name, contact_name: g.contact_name, email: g.email, phone: g.phone ?? '',
        group_size: g.group_size, group_staff: g.group_staff ?? '', age_range: g.age_range ?? '', notes: g.notes ?? '', enquiry_id: enquiryId ?? '',
      })}::jsonb)`]) as unknown as [typeof made];
  } catch (e) {
    const code = dbCode(e);
    if (code === 'SLOT_FULL' || code === 'SLOT_UNAVAILABLE') return problem('One of those times has just been taken. Please choose again.');
    return problem(messages[code] ?? messages.ERROR);
  }
  const first = made[0];
  if (g.send_email) {
    const when = `${visitWhen(first.day, first.starts_at)}${made.length > 1 ? ` (until ${run[run.length - 1].ends})` : ''}`;
    await send({ email: g.email, channels: ['email'] }, templates.groupBooked(g.group_name, when, first.reference),
      { booking_id: first.booking_id, template: 'groupBooked' });
  }
  revalidatePath('/admin/bookings');
  revalidatePath('/admin/groups');
  redirect(`/admin/bookings?day=${first.day}&sel=${first.booking_id}`);
}
