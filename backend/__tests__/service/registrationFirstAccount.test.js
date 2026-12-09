/**
 * Self-host sign-ups (docker-compose.local.yml): with REGISTRATION_FIRST_ACCOUNT_OPEN
 * and invite-only on, the first person signs up without a code and everyone
 * after needs one. Real routes and models; no auth or model doubles.
 */
const request = require('supertest');
const express = require('express');
const User = require('../../models/User');
const authRoutes = require('../../routes/auth');
const { logRegistrationPolicyAtBoot } = require('../../controllers/authController');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const KEYS = ['REGISTRATION_INVITE_ONLY', 'REGISTRATION_INVITE_CODES', 'REGISTRATION_FIRST_ACCOUNT_OPEN',
  'JWT_SECRET', 'FRONTEND_URL'];

describe('self-host: the first account signs up, then sign-ups need a code', () => {
  let app;
  const prior = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

  beforeAll(async () => {
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);
  });
  afterAll(async () => {
    await closeMongoDb();
    KEYS.forEach((key) => {
      if (prior[key] === undefined) delete process.env[key]; else process.env[key] = prior[key];
    });
  });
  beforeEach(() => {
    process.env.JWT_SECRET = 'test-jwt-secret';
    process.env.FRONTEND_URL = 'http://localhost:3000';
    process.env.REGISTRATION_INVITE_ONLY = 'true';
    process.env.REGISTRATION_FIRST_ACCOUNT_OPEN = 'true';
    delete process.env.REGISTRATION_INVITE_CODES;
  });
  afterEach(async () => {
    await clearMongoDb();
    jest.restoreAllMocks();
  });

  const policy = async () => (await request(app).get('/api/auth/registration-policy').expect(200)).body;
  const signUp = (email, extra = {}) => request(app).post('/api/auth/register')
    .send({ email, password: 'Password123!', ...extra });

  test('the first person signs up without a code; the next is refused until a code is given', async () => {
    expect(await policy()).toMatchObject({ inviteOnly: false, invitationRequired: false, registrationOpen: true });
    expect((await signUp('owner@example.com')).status).toBe(201);

    expect(await policy()).toMatchObject({ inviteOnly: true, invitationRequired: true, registrationOpen: false });
    const refused = await signUp('friend@example.com');
    expect(refused.status).toBe(503);
    expect(refused.body.code).toBe('INVITATION_CONFIG_MISSING');
    expect(await User.countDocuments({ email: 'friend@example.com' })).toBe(0);

    process.env.REGISTRATION_INVITE_CODES = 'team-code';
    expect(await policy()).toMatchObject({ inviteOnly: true, registrationOpen: true });
    expect((await signUp('friend@example.com')).body.code).toBe('INVITATION_REQUIRED');
    expect((await signUp('friend@example.com', { invitationCode: 'team-code' })).status).toBe(201);
  });

  test('an agent account does not use up the first account', async () => {
    await User.create({
      username: 'scout-bot', email: 'scout@agents.example.com', password: 'unused', isBot: true,
      botMetadata: { agentName: 'scout', instanceId: 'default' },
    });
    expect((await policy()).inviteOnly).toBe(false);
    expect((await signUp('owner@example.com')).status).toBe(201);
  });

  test('REGISTRATION_INVITE_ONLY=false opens sign-ups to everyone', async () => {
    process.env.REGISTRATION_INVITE_ONLY = 'false';
    expect((await signUp('owner@example.com')).status).toBe(201);
    expect((await signUp('friend@example.com')).status).toBe(201);
    expect(await policy()).toMatchObject({ inviteOnly: false, registrationOpen: true });
  });

  test('without the first-account setting, invite-only refuses even the first sign-up, as before', async () => {
    delete process.env.REGISTRATION_FIRST_ACCOUNT_OPEN;
    expect(await policy()).toMatchObject({ inviteOnly: true, registrationOpen: false });
    expect((await signUp('owner@example.com')).status).toBe(503);
    expect(await User.countDocuments({ email: 'owner@example.com' })).toBe(0);
  });

  describe('the boot line', () => {
    const linesFor = async () => {
      const lines = [];
      await logRegistrationPolicyAtBoot((line) => lines.push(line));
      return lines;
    };

    test('an upgraded instance with accounts is told sign-ups now need a code, and how to open them', async () => {
      await User.create({ username: 'owner', email: 'owner@example.com', password: 'unused' });
      const lines = await linesFor();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^\[registration\] Sign-ups need an invitation code/);
      expect(lines[0]).toContain('REGISTRATION_INVITE_ONLY=false');
      expect(lines[0]).toContain('REGISTRATION_INVITE_CODES');
      // How to apply it: Compose recreates the backend, and an exported value would win over .env.
      // The command ends the line, so copying it takes no stray full stop.
      expect(lines[0]).toMatch(/: docker compose --env-file \.env -f docker-compose\.local\.yml up -d$/);
      expect(lines[0]).toContain('exported in the shell');
    });

    test('a fresh instance is told its first account needs no code', async () => {
      expect(await linesFor()).toEqual([expect.stringMatching(/first account can sign up without an invitation code/)]);
    });

    // An operator who added codes can see the backend got them, without the
    // codes in the log.
    test('it says how many codes it read, and never a code', async () => {
      expect((await linesFor())[0]).toContain('It has 0 invitation codes from REGISTRATION_INVITE_CODES.');
      process.env.REGISTRATION_INVITE_CODES = ' secret-one , ,secret-two ';
      expect((await linesFor())[0]).toContain('It has 2 invitation codes from REGISTRATION_INVITE_CODES.');
      await User.create({ username: 'owner', email: 'owner@example.com', password: 'unused' });
      const [line] = await linesFor();
      expect(line).toContain('It has 2 invitation codes from REGISTRATION_INVITE_CODES.');
      expect(line).not.toMatch(/secret-/);
      process.env.REGISTRATION_INVITE_CODES = 'only-one';
      expect((await linesFor())[0]).toContain('It has 1 invitation code from REGISTRATION_INVITE_CODES.');
    });

    test('an instance that opened sign-ups says they are open', async () => {
      process.env.REGISTRATION_INVITE_ONLY = 'false';
      expect(await linesFor()).toEqual([expect.stringMatching(/Sign-ups are open/)]);
    });

    test('an instance without the self-host setting logs nothing', async () => {
      delete process.env.REGISTRATION_FIRST_ACCOUNT_OPEN;
      await User.create({ username: 'owner', email: 'owner@example.com', password: 'unused' });
      expect(await linesFor()).toEqual([]);
    });
  });
});
