/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * The message contract's columns on real PostgreSQL. pg-mem has its own
 * parser and type inference (review-checklist rule 55), so the migration and
 * the model's INSERT, SELECT and edit run here against a real server too.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

// The model reads `pool` from config/db-pg when it loads; this holder is filled
// with the test schema's pool before the model is required.
const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const MIGRATIONS = path.join(__dirname, '../../config/migrations');
const POD = 'aaaaaaaaaaaaaaaaaaaaaa01';
const USER = 'bbbbbbbbbbbbbbbbbbbbbb01';

real('message contract columns on real PostgreSQL', () => {
  let database;
  let pool;
  let PGMessage;

  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    database = await createRealPgSchema();
    pool = database.pool;
    mockDbPg.pool = pool;
    // eslint-disable-next-line global-require -- loaded after the pool holder is filled
    jest.isolateModules(() => { PGMessage = require('../../models/pg/Message'); });
  });
  afterEach(async () => {
    if (database) await database.close();
  });

  const seed = async () => {
    await pool.query("INSERT INTO users (_id, username, is_bot) VALUES ($1, 'nova', true)", [USER]);
    await pool.query("INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'Checkout', 'team', $2)", [POD, USER]);
  };

  it('upgrades a populated 0004 schema, keeping its rows with NULL summary and kind', async () => {
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-0004-'));
    try {
      fs.readdirSync(MIGRATIONS).filter((name) => name < '0005').forEach((name) => {
        fs.copyFileSync(path.join(MIGRATIONS, name), path.join(before, name));
      });
      await runPgMigrations(pool, before);
    } finally {
      fs.rmSync(before, { recursive: true, force: true });
    }
    await seed();
    await pool.query("INSERT INTO messages (pod_id, user_id, content) VALUES ($1, $2, 'kept')", [POD, USER]);

    expect(await runPgMigrations(pool)).toEqual(['0005_message_summary_kind.sql', '0006_message_receipt.sql', '0007_tool_call_caller_confinement.sql',
      '0008_pg_mirror_repair_runs.sql', '0009_message_top_level_answer.sql', '0010_record_openings.sql',
      '0011_thread_read_point.sql', '0012_mention_email.sql', '0013_email_sends.sql', '0014_pod_read_point.sql',
      '0015_agent_connect_codes.sql', '0016_agent_pod_read_cursors.sql',
      '0017_agent_first_contacts.sql', '0018_agent_digest_states.sql', '0019_agent_task_wake_states.sql',
      '0020_needs_you_email_quotas.sql', '0021_agent_computer_takeovers.sql', '0022_billing_events.sql',
      '0023_discord_summary_histories.sql', '0024_needs_you_emails.sql', '0025_agent_task_row_wake_states.sql',
      '0026_agent_provider_keys.sql', '0027_hosted_mcp_dcr_registrations.sql',
      '0028_waitlist_requests.sql', '0029_hand_backs.sql', '0030_message_actor.sql',
      '0031_daemon_setup_codes.sql', '0032_hand_back_overdue.sql', '0034_stalled_connect_episodes.sql',
      '0035_message_mention_targets.sql', '0036_agent_installers.sql', '0040_audit_logs.sql',
      '0041_hand_back_work_snapshot.sql',
      '0042_ownership_transfers.sql', '0043_tool_call_on_behalf_of.sql',
      '0044_agent_install_pods.sql',
      '0045_github_gig_deliveries.sql',
      '0046_github_gig_bindings.sql',
      '0047_onboarding_silence_episodes.sql',
      '0048_agent_reviews.sql',
      '0049_agent_turn_usage.sql',
      '0050_agent_run_reports.sql',
      '0051_person_record_tombstones.sql',
      '0052_agent_wake_limits.sql',
      '0053_message_owed_wakes.sql']);
    expect((await pool.query('SELECT content, summary, kind, receipt, mention_targets FROM messages')).rows)
      .toEqual([{
        content: 'kept', summary: null, kind: null, receipt: null, mention_targets: null,
      }]);
    expect(await runPgMigrations(pool)).toEqual([]);
  });

  describe('on the migrated schema', () => {
    beforeEach(async () => {
      await runPgMigrations(pool);
      await seed();
    });

    // F655: the actor columns, written by the server and never read back out.
    it('stores the owner and the person answered, and no read or write returns them', async () => {
      const owner = 'cccccccccccccccccccccc01';
      const asker = 'cccccccccccccccccccccc02';
      const row = await PGMessage.create(
        POD, USER, 'Done.', 'text', null, null, null, null, null, { summary: 'Done', kind: 'result' },
        false, null, { ownerUserId: owner, onBehalfOfUserId: asker },
      );
      const { rows: [kept] } = await pool.query(
        'SELECT owner_user_id, on_behalf_of_user_id FROM messages WHERE id = $1', [row.id],
      );
      expect(kept).toEqual({ owner_user_id: owner, on_behalf_of_user_id: asker });
      const reads = [row, await PGMessage.findById(String(row.id)), ...(await PGMessage.findByPodId(POD, 10)),
        await PGMessage.update(String(row.id), 'Edited.')];
      reads.forEach((read) => {
        expect(read).not.toHaveProperty('owner_user_id');
        expect(read).not.toHaveProperty('on_behalf_of_user_id');
      });
    });

    it('stores both fields and returns them on findById and findByPodId', async () => {
      const summary = `${'修'.repeat(119)}🙂`;
      const row = await PGMessage.create(
        POD, 
        USER, 
        'Fixed the redirect.', 
        'text',
        null, 
        null, 
        null, 
        null, 
        null, 
        { summary, kind: 'result' },
      );
      expect(row).toMatchObject({ summary, kind: 'result' });
      expect(await PGMessage.findById(String(row.id))).toMatchObject({ summary, kind: 'result' });
      const [listed] = await PGMessage.findByPodId(POD, 10);
      expect(listed).toMatchObject({ summary, kind: 'result' });
    });

    it('writes one field alone, and a plain post leaves both NULL', async () => {
      expect(await PGMessage.create(POD, USER, 'fyi', 'text', null, null, null, null, null, { summary: null, kind: 'fyi' }))
        .toMatchObject({ summary: null, kind: 'fyi' });
      expect(await PGMessage.create(POD, USER, 'plain', 'text'))
        .toMatchObject({ summary: null, kind: null });
    });

    it('keeps the reply guard with the extra columns in the INSERT', async () => {
      const root = await PGMessage.create(POD, USER, 'root', 'text');
      const reply = await PGMessage.create(
        POD, 
        USER, 
        'reply', 
        'text', 
        String(root.id), 
        null, 
        null, 
        null, 
        null,
        { summary: 'Answered', kind: 'answer' },
      );
      expect(reply).toMatchObject({ summary: 'Answered', kind: 'answer', thread_root_id: root.id });
    });

    it('stores a self-reported receipt as JSONB, returns it on both reads, and an edit clears it', async () => {
      const receipt = {
        adapter: 'claude', model: 'claude-opus-5-5', turns: 3, tools: ['Read', 'Bash'], durationMs: 41250, source: 'self-reported',
      };
      const row = await PGMessage.create(POD, USER, 'Done.', 'text', null, null, null, null, null, { receipt });
      expect(row.receipt).toEqual(receipt);
      expect((await PGMessage.findById(String(row.id))).receipt).toEqual(receipt);
      const [listed] = await PGMessage.findByPodId(POD, 10);
      expect(listed.receipt).toEqual(receipt);
      const { rows: [typed] } = await pool.query('SELECT jsonb_typeof(receipt) AS t FROM messages WHERE id = $1', [row.id]);
      expect(typed.t).toBe('object');
      expect((await PGMessage.update(String(row.id), 'Edited.')).receipt).toBeNull();
    });

    it('an edit clears the summary', async () => {
      const row = await PGMessage.create(
        POD, 
        USER, 
        'old', 
        'text', 
        null, 
        null, 
        null, 
        null, 
        null,
        { summary: 'The old claim', kind: 'result' },
      );
      expect(await PGMessage.update(String(row.id), 'new')).toMatchObject({ content: 'new', summary: null });
    });
  });
});
