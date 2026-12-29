/**
 * F548: the four Windows lines pasted into Command Prompt run the install and
 * the run line, but the `$env:` lines set nothing there, so `agent run` finds
 * no token and exits before it reaches the server. Its message said "export",
 * which is neither shell's word for it.
 */
import { noRunTokenMessage } from '../src/commands/agent.js';

describe('agent run: the message when no token is set (F548)', () => {
  it('on Windows, sends the person to PowerShell and shows the $env: lines', () => {
    const message = noRunTokenMessage({ name: 'scout', platform: 'win32' });
    expect(message).toMatch(/PowerShell/);
    expect(message).toMatch(/not Command Prompt/);
    expect(message).toContain('$env:COMMONLY_API_URL="…"');
    expect(message).toContain('$env:COMMONLY_AGENT_TOKEN="…"');
    expect(message).not.toMatch(/\bexport\b/);
  });

  it.each([['darwin'], ['linux']])('on %s, names export for the separate lines, not PowerShell', (platform) => {
    const message = noRunTokenMessage({ name: 'scout', platform });
    expect(message).toContain('export COMMONLY_API_URL + COMMONLY_AGENT_TOKEN');
    expect(message).not.toMatch(/PowerShell|\$env:/);
  });

  // The person usually got here from a run command with no key in it, so the
  // first thing named is where to get a line that carries one.
  it.each([['win32'], ['darwin'], ['linux']])('on %s, sends the person to Connect on Your Team first', (platform) => {
    const message = noRunTokenMessage({ name: 'scout', platform });
    expect(message).toContain('Open Your Team, press Connect or Reconnect on this agent, and paste the whole line it gives you.');
    expect(message.indexOf('press Connect')).toBeLessThan(message.indexOf('COMMONLY_API_URL'));
  });

  it('names the agent and the attach fallback on every platform', () => {
    for (const platform of ['win32', 'darwin']) {
      const message = noRunTokenMessage({ name: 'scout', platform });
      expect(message).toContain("No token for 'scout'");
      expect(message).toMatch(/agent attach <adapter> --pod <podId> --name scout/);
    }
  });
});
