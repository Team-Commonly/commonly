/**
 * F731: public seats are offered the hand-back tools (ADR-037). F654 withheld
 * them because commonly_send_plan puts a card in front of a named person; the
 * server's reviewer rule is the guard instead (a person in the pod who is
 * neither the one who asked nor the agent's owner), as for
 * commonly_request_decision, which public seats always had.
 * backend/__tests__/service/handBack.publicSeat.test.js shows the rule holding
 * for a public seat's credential.
 */
import {
  PUBLIC_ONLY_WITHHELD_TOOLS, PUBLIC_SEAT_WITHHELD_TOOLS, PUBLIC_WITHHELD_TOOLS, publicSeatWithheldTools,
} from '../src/lib/public-withheld-tools.js';
import { PUBLIC_GOOSE_TOOLS } from '../src/lib/adapters/goose.js';
import { buildQwenMcpConfig, publicExcludedTools } from '../src/lib/adapters/qwen.js';

const HAND_BACK_TOOLS = [
  'commonly_send_plan', 'commonly_hand_back', 'commonly_get_hand_back', 'commonly_withdraw_hand_back',
];

const server = { name: 'commonly', transport: 'stdio', command: [process.execPath, '/tmp/commonly-mcp-test.mjs'] };
const qwenEntry = (ctx) => buildQwenMcpConfig([server], {
  credentialFile: '/tmp/cred', instanceUrl: 'https://api.commonly.me', ...ctx,
}).mcpServers.commonly;

describe('hand-back tools on public seats (ADR-037, F731)', () => {
  test('no public seat withholds any of the four, owner-woken turn or not', () => {
    for (const tool of HAND_BACK_TOOLS) {
      expect(PUBLIC_SEAT_WITHHELD_TOOLS).not.toContain(tool);
      expect(PUBLIC_ONLY_WITHHELD_TOOLS).not.toContain(tool);
      expect(PUBLIC_WITHHELD_TOOLS).not.toContain(tool);
      expect(publicSeatWithheldTools({})).not.toContain(tool);
      expect(publicSeatWithheldTools({ ownerWoken: true })).not.toContain(tool);
    }
  });

  test("Goose's public allowlist offers all four", () => {
    for (const tool of HAND_BACK_TOOLS) expect(PUBLIC_GOOSE_TOOLS).toContain(tool);
  });

  test('a public Qwen seat excludes none of them, and still excludes what stays withheld', () => {
    const names = publicExcludedTools(['commonly'], {});
    const excluded = qwenEntry({ publicSeat: true }).excludeTools;
    for (const tool of HAND_BACK_TOOLS) {
      expect(names).not.toContain(tool);
      expect(names).not.toContain(`mcp__commonly__${tool}`);
      expect(excluded).not.toContain(tool);
    }
    expect(excluded).toContain('commonly_attach_file');
    expect(excluded).toContain('commonly_delete_message');
  });
});
