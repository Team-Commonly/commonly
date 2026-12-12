// @ts-nocheck
const fs = require('fs');
const path = require('path');
const { preserveFullSyncSections } = require('../../../services/agentMemoryService');

describe('agent memory full-mode sync preservation & dedupe order (#4404)', () => {
  it('preserveFullSyncSections carries over system_exchanges and cycles while replacing caller sections', () => {
    const existing = {
      long_term: { content: 'old memory', visibility: 'private' },
      soul: { content: 'old soul', visibility: 'private' },
      system_exchanges: {
        entries: [{ kind: 'welcome', summary: 'First install', ts: '2026-12-01T00:00:00Z' }],
      },
      cycles: {
        entries: [{ ts: '2026-12-02T00:00:00Z', content: 'Checked inbox' }],
      },
    };
    const incoming = {
      long_term: { content: 'new snapshot', visibility: 'private' },
    };

    const result = preserveFullSyncSections(existing, incoming);
    expect(result.long_term).toEqual({ content: 'new snapshot', visibility: 'private' });
    expect(result.soul).toBeUndefined();
    expect(result.system_exchanges).toEqual(existing.system_exchanges);
    expect(result.cycles).toEqual(existing.cycles);
  });

  it('preserveFullSyncSections handles empty existing sections cleanly', () => {
    const incoming = { long_term: { content: 'fresh', visibility: 'private' } };
    const result = preserveFullSyncSections(undefined, incoming);
    expect(result).toEqual(incoming);
    expect(result.system_exchanges).toBeUndefined();
    expect(result.cycles).toBeUndefined();
  });

  it('POST /memory/sync checks dedupKey before appending cycles on mixed payloads', () => {
    const routeSrc = fs.readFileSync(
      path.join(__dirname, '../../../routes/agentsRuntime.ts'),
      'utf8',
    );
    const syncIdx = routeSrc.indexOf("router.post('/memory/sync'");
    expect(syncIdx).toBeGreaterThan(-1);
    const syncBody = routeSrc.slice(syncIdx, syncIdx + 6500);
    const dedupCheckIdx = syncBody.indexOf('existing?.lastSyncKey === dedupKey');
    const mixedAppendIdx = syncBody.indexOf('await appendCycle', dedupCheckIdx);
    expect(dedupCheckIdx).toBeGreaterThan(-1);
    expect(mixedAppendIdx).toBeGreaterThan(dedupCheckIdx);
    expect(syncBody).toContain('preserveFullSyncSections(');
  });
});
