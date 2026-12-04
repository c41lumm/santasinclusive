/**
 * DMARC reports: automatic daily summaries from Google, Microsoft, Yahoo and others about email sent as the grotto.
 * They are for checking email set-up, not for anyone to read or answer, so the Inbox leaves them out.
 */
export function isDmarcReport(from: string, subject: string) {
  const address = (from.match(/<([^>]+)>/)?.[1] ?? from).toLowerCase();
  return /dmarc/.test(address) || /^\s*report\s+domain:/i.test(subject) || /\bdmarc\b.*\breport\b/i.test(subject);
}
