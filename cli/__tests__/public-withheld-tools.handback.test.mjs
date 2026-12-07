/**
 * F731: public seats are offered the hand-back tools (ADR-037) on a turn the
 * server guards. F654 withheld them because commonly_send_plan puts a card in
 * front of a named person; the server's reviewer rule is the guard instead (a
 * person in the pod who is neither the one who asked nor the agent's owner,
 * and on a stranger's turn the one who asked must be someone whose message
 * woke it). That last rule needs the turn's own credential, bound to its
 * events, so a turn without one (the seat token after a failed mint, or a
 * server too old to bind it) is not offered them.
 * backend/__tests__/service/handBack.publicSeat.test.js shows the rule holding
 * for a public seat's credential.
 */
import {
  HAND_BACK_TOOLS, PUBLIC_ONLY_WITHHELD_TOOLS, PUBLIC_SEAT_WITHHELD_TOOLS, PUBLIC_WITHHELD_TOOLS,
  handBackOffered, publicSeatWithheldTools,
} from '../src/lib/public-withheld-tools.js';
import { PUBLIC_GOOSE_TOOLS } from '../src/lib/adapters/goose.js';
import { buildQwenMcpConfig, publicExcludedTools } from '../src/lib/adapters/qwen.js';
import { buildPublicClaudePolicyArgs } from '../src/lib/adapters/claude.js';

const FOUR = [
  'commonly_send_plan', 'commonly_hand_back', 'commonly_get_hand_back', 'commonly_withdraw_hand_back',
];

const server = { name: 'commonly', transport: 'stdio', command: [process.execPath, '/tmp/commonly-mcp-test.mjs'] };
const qwenEntry = (ctx) => buildQwenMcpConfig([server], {
  credentialFile: '/tmp/cred', instanceUrl: 'https://api.commonly.me', ...ctx,
}).mcpServers.commonly;
const claudeDenies = (ctx) => {
  const args = buildPublicClaudePolicyArgs(['mcp__commonly__*'], { platform: 'linux', ...ctx });
  return args.slice(args.indexOf('--disallowedTools') + 1);
};

describe('hand-back tools on public seats (ADR-037, F731)', () => {
  test('the four are the hand-back tools, and no fixed list withholds them', () => {
    expect([...HAND_BACK_TOOLS]).toEqual(FOUR);
    for (const tool of FOUR) {
      expect(PUBLIC_SEAT_WITHHELD_TOOLS).not.toContain(tool);
      expect(PUBLIC_ONLY_WITHHELD_TOOLS).not.toContain(tool);
      expect(PUBLIC_WITHHELD_TOOLS).not.toContain(tool);
    }
  });

  test('a turn the server guards is offered all four: a stranger turn bound to its events, or one the owner woke', () => {
    for (const ctx of [{ handBackGuarded: true }, { ownerWoken: true }, { ownerWoken: true, handBackGuarded: true }]) {
      expect(handBackOffered(ctx)).toBe(true);
      for (const tool of FOUR) expect(publicSeatWithheldTools(ctx)).not.toContain(tool);
    }
  });

  test.each([
    ['a turn on the seat token, or a server too old to bind it', {}],
    ['no context at all', undefined],
    ['a flag that is not a literal true', { handBackGuarded: 'true', ownerWoken: 1 }],
  ])('%s withholds all four', (_name, ctx) => {
    expect(handBackOffered(ctx)).toBe(false);
    expect(publicSeatWithheldTools(ctx)).toEqual([...PUBLIC_SEAT_WITHHELD_TOOLS, ...FOUR]);
  });

  test("Goose's public allowlist holds all four, for the turns that may have them", () => {
    for (const tool of FOUR) expect(PUBLIC_GOOSE_TOOLS).toContain(tool);
  });

  test('a public Qwen seat excludes all four on an unguarded turn, and none on a guarded one', () => {
    const open = qwenEntry({ publicSeat: true, handBackGuarded: true }).excludeTools;
    const shut = qwenEntry({ publicSeat: true }).excludeTools;
    for (const tool of FOUR) {
      // The --exclude-tools list names both spellings; the server entry the bare name.
      expect(publicExcludedTools(['commonly'], { handBackGuarded: true })).not.toContain(`mcp__commonly__${tool}`);
      expect(publicExcludedTools(['commonly'], {})).toContain(`mcp__commonly__${tool}`);
      expect(open).not.toContain(tool);
      expect(shut).toContain(tool);
    }
    for (const excluded of [open, shut]) {
      expect(excluded).toContain('commonly_attach_file');
      expect(excluded).toContain('commonly_delete_message');
    }
  });

  test('a public Claude seat denies all four on an unguarded turn, and none on a guarded one', () => {
    const shut = claudeDenies({});
    const open = claudeDenies({ handBackGuarded: true });
    for (const tool of FOUR) {
      expect(shut).toContain(`mcp__commonly__${tool}`);
      expect(open).not.toContain(`mcp__commonly__${tool}`);
    }
    expect(open).toContain('mcp__commonly__commonly_delete_message');
  });
});
