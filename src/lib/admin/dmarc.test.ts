import { describe, expect, it } from 'vitest';
import { isDmarcReport } from './dmarc';

describe('isDmarcReport', () => {
  it('spots reports by sender', () => {
    expect(isDmarcReport('noreply-dmarc-support@google.com', 'Report domain: santasinclusivegrotto.co.uk Submitter: google.com')).toBe(true);
    expect(isDmarcReport('DMARC Aggregate Report <dmarcreport@microsoft.com>', '[Preview] Report Domain: santasinclusivegrotto.co.uk')).toBe(true);
  });
  it('spots reports by subject', () => {
    expect(isDmarcReport('reports@example.net', 'Report Domain: santasinclusivegrotto.co.uk Submitter: example.net Report-ID: 123')).toBe(true);
    expect(isDmarcReport('postmaster@example.org', 'DMARC Aggregate Report for santasinclusivegrotto.co.uk')).toBe(true);
  });
  it('leaves ordinary emails alone', () => {
    expect(isDmarcReport('Jane Smith <jane@example.com>', 'Re: Your visit to Santa')).toBe(false);
    expect(isDmarcReport('school@example.sch.uk', 'Report on our class visit')).toBe(false);
  });
});
