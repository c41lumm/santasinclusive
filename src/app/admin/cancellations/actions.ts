'use server';
import { revalidatePath } from 'next/cache';
import { requireStaff } from '@/lib/auth/staff';
import { cancelNotices, markNoticesRead } from '@/lib/admin/cancel-notices';
import type { FormState } from '@/lib/forms';

/** Clears the bell: every recent cancellation counts as seen, here and in the Inbox */
export async function markCancellationsSeen(_prev: FormState, _fd: FormData): Promise<FormState> {
  const me = await requireStaff(['admin', 'lead_elf']);
  const unread = (await cancelNotices()).filter((n) => !n.read_at && !n.archived_at).map((n) => n.booking_id);
  await markNoticesRead(unread, me.name);
  revalidatePath('/admin', 'layout');
  return { done: unread.length === 1 ? 'Marked 1 cancellation as seen.' : `Marked ${unread.length} cancellations as seen.` };
}
