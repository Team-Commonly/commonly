// Setup used to end on "This computer is set up" with no coding agent installed,
// and the first agent added to that computer then couldn't run.
import { jest } from '@jest/globals';
import { noHarnessNote } from '../src/lib/missing-harness.js';

describe('the note setup ends on when no harness is installed', () => {
  test('names what to install and how to sign in, on one line', async () => {
    const note = await noHarnessNote({ detect: async () => null, names: ['claude', 'codex'] });
    expect(note).toMatch(/^Note: no coding agent was found on this computer/);
    expect(note).toContain('i -g @anthropic-ai/claude-code');
    expect(note).toContain('i -g @openai/codex');
    expect(note).not.toContain('\n');
  });

  test('says nothing when any adapter is installed, and stops looking there', async () => {
    const detect = jest.fn(async (name) => (name === 'pi' ? { version: '1' } : null));
    expect(await noHarnessNote({ detect, names: ['claude', 'pi', 'goose'] })).toBeNull();
    expect(detect.mock.calls.map(([name]) => name)).toEqual(['claude', 'pi']);
  });

  test('a probe that throws counts as not installed', async () => {
    expect(await noHarnessNote({ detect: async () => { throw new Error('x'); }, names: ['claude'] })).toContain('Note:');
  });
});
