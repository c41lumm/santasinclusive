'use server';
import { redirect } from 'next/navigation';
import { asPublic, db } from '@/lib/db';
import { detailsSchema, finishedDetailsSchema, ukMobile } from '@/lib/booking-schema';
import { bookingContact } from '@/lib/booking-contact';
import { isToken } from '@/lib/public-data';
import { send } from '@/lib/notify/send';
import { templates } from '@/lib/notify/templates';
import { alertLateCancellation } from '@/lib/notify/late-cancel-alert';
import { dbCode, messages, problem, text, ticked, zodErrors, type FormState } from '@/lib/forms';

// Each action is bound to the family's link token; the database checks the token on every call.

/** "About your child": "Save and finish", or "Save and come back later" (submitted with later=1) */
export async function saveDetails(token: string, _prev: FormState, fd: FormData): Promise<FormState> {
  if (!isToken(token)) return problem(messages.NOT_FOUND);
  let input: Record<string, unknown> = {};
  try { input = JSON.parse(text(fd, 'details') ?? '{}'); } catch { /* the schema reports it */ }
  input.consent = ticked(fd, 'consent');
  const later = fd.get('later') === '1';
  const parsed = (later ? detailsSchema : finishedDetailsSchema).safeParse(input);
  if (!parsed.success) return zodErrors(parsed.error);
  const { consent: _consent, ...details } = parsed.data;
  try {
    await asPublic((sql) => [sql`select update_booking_details(${token}::uuid, ${JSON.stringify(details)}::jsonb)`]);
  } catch (e) {
    return problem(messages[dbCode(e)]);
  }
  redirect(`/booking/${token}?done=${later ? 'saved_later' : 'saved'}`);
}

export async function moveBooking(token: string, slotId: string, _prev: FormState, _fd: FormData): Promise<FormState> {
  if (!isToken(token) || !isToken(slotId)) return problem(messages.NOT_FOUND);
  try {
    await asPublic((sql) => [sql`select move_booking(${token}::uuid, ${slotId}::uuid)`]);
  } catch (e) {
    return problem(messages[dbCode(e)]);
  }
  const c = await bookingContact(token);
  if (c) await send(c.to, templates.moved(c.visit), { booking_id: c.bookingId, template: 'moved' });
  redirect(`/booking/${token}?done=moved`);
}

export async function cancelBooking(token: string, _prev: FormState, _fd: FormData): Promise<FormState> {
  if (!isToken(token)) return problem(messages.NOT_FOUND);
  const c = await bookingContact(token); // read first, for the time in the message
  try {
    await asPublic((sql) => [sql`select cancel_booking(${token}::uuid)`]);
  } catch (e) {
    return problem(messages[dbCode(e)]);
  }
  if (c) await send(c.to, templates.cancelled(c.visit), { booking_id: c.bookingId, template: 'cancelled' });
  if (c) await alertLateCancellation(c.bookingId, null);
  redirect(`/booking/${token}?done=cancelled`);
}

export async function confirmVisit(token: string, _prev: FormState, _fd: FormData): Promise<FormState> {
  if (!isToken(token)) return problem(messages.NOT_FOUND);
  try {
    await asPublic((sql) => [sql`select confirm_attendance(${token}::uuid)`]);
  } catch (e) {
    return problem(messages[dbCode(e)]);
  }
  redirect(`/booking/${token}?done=confirmed`);
}

/**
 * "Add your mobile": so the team can reach the family on the day. Only fills in a missing number on a visit that is
 * still booked; it never changes a number already given, or how they chose to get their reminders.
 */
export async function addMobile(token: string, _prev: FormState, fd: FormData): Promise<FormState> {
  if (!isToken(token)) return problem(messages.NOT_FOUND);
  const phone = ukMobile.safeParse(text(fd, 'phone') ?? '');
  if (!phone.success) return { errors: [{ field: 'phone', message: 'Please give a UK mobile number, starting 07' }] };
  const done = await db()`
    update households h set phone = ${phone.data}
    from bookings b
    where b.manage_token = ${token}::uuid and b.household_id = h.id and b.status in ('pending_review', 'confirmed') and h.phone is null
    returning h.id` as { id: string }[];
  if (!done.length) return problem('We could not add it. If you have already given us a mobile, there is nothing more to do.');
  return { done: 'Thank you. We will only use it to reach you about your visit.' };
}
