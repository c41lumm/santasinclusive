'use client';
import { ActionForm, TextField } from '@/components/form';
import type { FormState } from '@/lib/forms';

/** The "Add your mobile" box on the family's booking page */
export function MobileForm({ action }: { action: (prev: FormState, fd: FormData) => Promise<FormState> }) {
  return (
    <ActionForm action={action} submitLabel="Add my mobile" success={(t) => <p className="success" style={{ margin: 0 }}>{t}</p>}>
      <TextField name="phone" label="Mobile number" type="tel" inputMode="tel" autoComplete="tel" hint="A UK mobile, starting 07" />
    </ActionForm>
  );
}
