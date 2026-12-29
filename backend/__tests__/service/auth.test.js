const request = require('supertest');
const express = require('express');
// eslint-disable-next-line no-unused-vars
const mongoose = require('mongoose');
const User = require('../../models/User');
const jwt = require('jsonwebtoken');
const { issueEmailVerificationToken } = require('../../services/emailVerificationTokenService');
const { issueSessionToken } = require('../../services/sessionTokenService');
const Pod = require('../../models/Pod');
const DeviceAuthorization = require('../../models/DeviceAuthorization');
const { hashDeviceCredential } = require('../../services/deviceAuthorizationService');
const refusedAccess = require('../../services/refusedAccessService');

const noteRefused = jest.spyOn(refusedAccess, 'noteRefusedSignIn');
const authRoutes = require('../../routes/auth');
const {
  setupMongoDb,
  closeMongoDb,
  clearMongoDb,
  generateTestToken,
  waitFor,
  useNativeModelEnv,
} = require('../utils/testUtils');

describe('Auth Routes Integration Tests', () => {
  let app;

  // The register test waits on Scout joining the new workspace.
  useNativeModelEnv();

  // Setup and teardown for MongoDB and Express app
  beforeAll(async () => {
    await setupMongoDb();

    // Create a minimal Express app for testing
    app = express();
    app.use(express.json());

    // Set environment variables for testing
    process.env.JWT_SECRET = 'test-jwt-secret';
    process.env.FRONTEND_URL = 'http://localhost:3000';

    // Register auth routes
    app.use('/api/auth', authRoutes);
  });

  afterAll(async () => {
    await closeMongoDb();
  });

  afterEach(async () => {
    await clearMongoDb();
    jest.clearAllMocks();
    delete process.env.REGISTRATION_INVITE_ONLY;
    delete process.env.REGISTRATION_INVITE_CODES;
  });

  describe('POST /api/auth/register', () => {
    it('should register a new user successfully', async () => {
      const userData = {
        username: 'testuser',
        email: 'test@example.com',
        password: 'Password123!',
      };

      const response = await request(app)
        .post('/api/auth/register')
        .send(userData)
        .expect(201);

      expect(response.body.message).toContain('User registered successfully');

      // Verify user was created in the database
      const user = await User.findOne({ email: userData.email });
      expect(user).toBeTruthy();
      expect(user.username).toBe(userData.username);
      expect(typeof user.verified).toBe('boolean');
    });

    // TASK-290 A: the register page sends no username; the handle comes from
    // the email, and the signup gets its workspace like any other.
    it('registers without a username, deriving one from the email', async () => {
      await request(app)
        .post('/api/auth/register')
        .send({ email: 'Ada.Lovelace@example.com', password: 'Password123!' })
        .expect(201);

      const user = await User.findOne({ email: 'ada.lovelace@example.com' });
      expect(user.username).toBe('ada-lovelace');
      expect(await Pod.countDocuments({ createdBy: user._id })).toBe(1);
    });

    it('creates a default private workspace pod owned by the new user', async () => {
      const userData = {
        username: 'workspaceowner',
        email: 'workspace@example.com',
        password: 'Password123!',
      };

      await request(app)
        .post('/api/auth/register')
        .send(userData)
        .expect(201);

      const user = await User.findOne({ email: userData.email });
      expect(user).toBeTruthy();

      const pods = await Pod.find({ createdBy: user._id });
      expect(pods).toHaveLength(1);
      const pod = pods[0];
      expect(pod.name).toBe('My Workspace');
      expect(pod.type).toBe('chat');
      expect(pod.joinPolicy).toBe('invite-only');
      // Membership changed by plan D4 (the Guide, PR #911; renamed Scout —
      // agentName 'scout' — 2026-08-13): the workspace's first inhabitants
      // are the creator AND the per-user scout agent — the "sole member"
      // assertion encoded the pre-Guide behavior.
      //
      // TASK-149 split those two: the creator is a member on the response path,
      // the Guide is installed by the queued onboarding tail, so membership is
      // re-read after the Guide lands rather than sampled at the 201.
      //
      // Waited on THIS pod's member count, not on 'some scout user exists':
      // each signup forks its own per-user Guide identity, so a bot lookup
      // global to the database can match an earlier test's Guide and return
      // before this workspace has one.
      const memberIds = pod.members.map((m) => m.toString());
      expect(memberIds).toContain(user._id.toString());

      await waitFor(async () => {
        const current = await Pod.findById(pod._id);
        return current.members.length === 2;
      });

      const withGuide = await Pod.findById(pod._id);
      const memberIdsWithGuide = withGuide.members.map((m) => m.toString());
      expect(memberIdsWithGuide).toContain(user._id.toString());
      expect(memberIdsWithGuide).toHaveLength(2);
      const guideId = memberIdsWithGuide.find((id) => id !== user._id.toString());
      const guide = await User.findById(guideId);
      expect(guide.isBot).toBe(true);
      expect(guide.botMetadata.agentName).toBe('scout');
    });

    it('defaults entitlements.cloudAgents to false for new signups', async () => {
      await request(app)
        .post('/api/auth/register')
        .send({
          username: 'gateduser',
          email: 'gated@example.com',
          password: 'Password123!',
        })
        .expect(201);

      const user = await User.findOne({ email: 'gated@example.com' });
      expect(user.entitlements.cloudAgents).toBe(false);
    });

    it('should return 400 for existing user', async () => {
      // Create a user first
      const existingUser = new User({
        username: 'existinguser',
        email: 'existing@example.com',
        password: 'Password123!',
      });
      await existingUser.save();

      // Try to register with the same email
      const userData = {
        username: 'newuser',
        email: 'existing@example.com',
        password: 'Password123!',
      };

      const response = await request(app)
        .post('/api/auth/register')
        .send(userData)
        .expect(400);

      expect(response.body.error).toContain('User already exists');
    });

    it('should return 400 for existing username', async () => {
      const existingUser = new User({
        username: 'existinguser',
        email: 'existing@example.com',
        password: 'Password123!',
      });
      await existingUser.save();

      const response = await request(app)
        .post('/api/auth/register')
        .send({
          username: 'existinguser',
          email: 'different@example.com',
          password: 'Password123!',
        })
        .expect(400);

      expect(response.body.error).toContain('Username already exists');
    });

    // A missing username is no longer one of them: it is derived (TASK-290 A,
    // the test above).
    it('should validate required fields', async () => {
      // Missing email
      const missingEmail = {
        username: 'testuser',
        password: 'Password123!',
      };

      await request(app)
        .post('/api/auth/register')
        .send(missingEmail)
        .expect(400);

      // Missing password
      const missingPassword = {
        username: 'testuser',
        email: 'test@example.com',
      };

      await request(app)
        .post('/api/auth/register')
        .send(missingPassword)
        .expect(400);
    });

    it('should reject registration without invite code when invite-only mode is enabled', async () => {
      process.env.REGISTRATION_INVITE_ONLY = '1';
      process.env.REGISTRATION_INVITE_CODES = 'alpha-123';

      const response = await request(app)
        .post('/api/auth/register')
        .send({
          username: 'testuser',
          email: 'test@example.com',
          password: 'Password123!',
        })
        .expect(403);

      expect(response.body.code).toBe('INVITATION_REQUIRED');
    });

    it('should register when invite code is valid in invite-only mode', async () => {
      process.env.REGISTRATION_INVITE_ONLY = '1';
      process.env.REGISTRATION_INVITE_CODES = 'alpha-123';

      const response = await request(app)
        .post('/api/auth/register')
        .send({
          username: 'testuser',
          email: 'test@example.com',
          password: 'Password123!',
          invitationCode: 'alpha-123',
        })
        .expect(201);

      expect(response.body.message).toContain('User registered successfully');
    });
  });

  describe('GET /api/auth/registration-policy', () => {
    it('should return invite-only policy state', async () => {
      process.env.REGISTRATION_INVITE_ONLY = '1';
      process.env.REGISTRATION_INVITE_CODES = 'alpha-123';

      const response = await request(app)
        .get('/api/auth/registration-policy')
        .expect(200);

      expect(response.body).toMatchObject({
        inviteOnly: true,
        invitationRequired: true,
        hasInvitationCodes: true,
        registrationOpen: true,
      });
    });
  });

  describe('POST /api/auth/login', () => {
    it('notes a refused sign-in by account, and answers the same when there is none', async () => {
      noteRefused.mockClear();
      const user = await User.create({
        username: 'refused', email: 'refused@example.com', password: 'Password123!', verified: true,
      });
      const signIn = (email, password) => request(app).post('/api/auth/login').send({ email, password });
      const known = await signIn('refused@example.com', 'WrongPassword123!');
      const unknown = await signIn('nobody@example.com', 'WrongPassword123!');
      expect([unknown.status, unknown.body]).toEqual([known.status, known.body]);
      expect(known.status).toBe(400);
      expect((await signIn('refused@example.com', 'Password123!')).status).toBe(200);
      // Only the account's id is handed over: never the email or the password.
      expect(noteRefused.mock.calls.map((args) => args.map((arg) => arg && String(arg)))).toEqual([[String(user._id)], [undefined]]);
    });

    it('should login a verified user successfully', async () => {
      // Create a verified user
      const user = new User({
        username: 'testuser',
        email: 'test@example.com',
        password: 'Password123!',
        verified: true,
      });
      await user.save();

      const loginData = {
        email: 'test@example.com',
        password: 'Password123!',
      };

      const response = await request(app)
        .post('/api/auth/login')
        .send(loginData)
        .expect(200);

      expect(response.body.token).toBeDefined();
      expect(response.body.verified).toBe(true);
    });

    it('should login an unverified user and return its verification state', async () => {
      // Create an unverified user
      const user = new User({
        username: 'testuser',
        email: 'test@example.com',
        password: 'Password123!',
        verified: false,
      });
      await user.save();

      const loginData = {
        email: 'test@example.com',
        password: 'Password123!',
      };

      const response = await request(app)
        .post('/api/auth/login')
        .send(loginData)
        .expect(200);

      expect(response.body.token).toBeDefined();
      expect(response.body.verified).toBe(false);
      expect(response.body.user).toMatchObject({
        email: 'test@example.com',
        verified: false,
      });
    });

    it('should not login with incorrect password', async () => {
      // Create a user
      const user = new User({
        username: 'testuser',
        email: 'test@example.com',
        password: 'Password123!',
        verified: true,
      });
      await user.save();

      const loginData = {
        email: 'test@example.com',
        password: 'WrongPassword123!',
      };

      const response = await request(app)
        .post('/api/auth/login')
        .send(loginData)
        .expect(400);

      expect(response.body.error).toContain('Invalid credentials');
    });

    it('should not login a non-existent user', async () => {
      const loginData = {
        email: 'nonexistent@example.com',
        password: 'Password123!',
      };

      const response = await request(app)
        .post('/api/auth/login')
        .send(loginData)
        .expect(400);

      expect(response.body.error).toBe('Invalid credentials');
    });
  });

  describe('GET /api/auth/verify-email', () => {
    it('should verify a user email with valid token', async () => {
      // Create an unverified user
      const user = new User({
        username: 'testuser',
        email: 'test@example.com',
        password: 'Password123!',
        verified: false,
      });
      await user.save();

      // Generate a valid token
      const token = issueEmailVerificationToken(user._id);

      const response = await request(app)
        .get(`/api/auth/verify-email?token=${token}`)
        .expect(200);

      expect(response.body.message).toContain('Email verified successfully');

      // Verify user is now verified in the database
      const updatedUser = await User.findById(user._id);
      expect(updatedUser.verified).toBe(true);
    });

    it('should not verify with an invalid token', async () => {
      const response = await request(app)
        .get('/api/auth/verify-email?token=invalid-token')
        .expect(400);

      expect(response.body.error).toContain('Invalid or expired token');
    });

    it('refuses a revoked session JWT without changing email verification', async () => {
      const user = await User.create({
        username: 'revoked-session', email: 'revoked@example.com',
        password: 'Password123!', verified: false,
      });
      const sessionToken = issueSessionToken(user);
      await User.updateOne({ _id: user._id }, { $inc: { tokenVersion: 1 } });

      await request(app)
        .get('/api/auth/verify-email')
        .query({ token: sessionToken })
        .expect(400);
      expect((await User.findById(user._id)).verified).toBe(false);
    });

    it('requires a new link for ambiguous legacy id-only verification tokens', async () => {
      const user = await User.create({
        username: 'legacy-email', email: 'legacy@example.com',
        password: 'Password123!', verified: false,
      });
      const legacyToken = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '1d' });
      await request(app)
        .get('/api/auth/verify-email')
        .query({ token: legacyToken })
        .expect(400);
      expect((await User.findById(user._id)).verified).toBe(false);
    });
  });

  describe('GET /api/auth/user', () => {
    it('should get current user with valid token', async () => {
      // Create a user
      const user = new User({
        username: 'testuser',
        email: 'test@example.com',
        password: 'Password123!',
        verified: true,
      });
      await user.save();

      // Generate a valid token
      const token = generateTestToken(user._id);

      const response = await request(app)
        .get('/api/auth/user')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      expect(response.body.username).toBe('testuser');
      expect(response.body.email).toBe('test@example.com');
      // Password should not be included
      expect(response.body.password).toBeUndefined();
    });

    it('should return 401 without token', async () => {
      const response = await request(app).get('/api/auth/user').expect(401);

      expect(response.body.msg).toContain('No token');
    });

    it('should return 401 with invalid token', async () => {
      const response = await request(app)
        .get('/api/auth/user')
        .set('Authorization', 'Bearer invalid-token')
        .expect(401);

      expect(response.body.msg).toContain('Token is not valid');
    });
  });

  describe('CLI device authorization', () => {
    const createVerifiedUser = async () => {
      const user = new User({
        username: 'device-owner',
        email: 'device-owner@example.com',
        password: 'Password123!',
        verified: true,
      });
      await user.save();
      return user;
    };

    const startAuthorization = async () => request(app)
      .post('/api/auth/device/start')
      .send({ clientName: 'commonly-cli', clientVersion: '0.1.26', hostname: 'sam-laptop' })
      .expect(201);

    it('declares a zero-delay TTL reaper in addition to endpoint expiry checks', () => {
      const expiryIndex = DeviceAuthorization.schema.indexes()
        .find(([keys]) => Object.prototype.hasOwnProperty.call(keys, 'expiresAt'));
      expect(expiryIndex).toBeDefined();
      expect(expiryIndex[1]).toEqual(expect.objectContaining({ expireAfterSeconds: 0 }));
    });

    it('hands an approved token to exactly one poller and persists only its digest', async () => {
      const user = await createVerifiedUser();
      const browserToken = generateTestToken(user._id);
      const start = await startAuthorization();

      expect(start.body).toMatchObject({
        verifyUrl: 'http://localhost:3000/cli/authorize',
        expiresIn: 600,
        interval: 5,
      });
      expect(start.body.deviceCode).toBeTruthy();
      expect(start.body.userCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);

      const storedRequest = await DeviceAuthorization.findOne();
      expect(storedRequest.deviceCodeHash).not.toBe(start.body.deviceCode);
      expect(storedRequest.userCodeHash).not.toBe(start.body.userCode.replace('-', ''));

      await request(app)
        .post('/api/auth/device/poll')
        .send({ deviceCode: start.body.deviceCode })
        .expect(200)
        .expect({ status: 'authorization_pending' });

      const confirmation = await request(app)
        .post('/api/auth/device/authorize')
        .set('Authorization', `Bearer ${browserToken}`)
        .send({ userCode: start.body.userCode })
        .expect(200);
      expect(confirmation.body).toMatchObject({
        status: 'pending',
        request: { hostname: 'sam-laptop', clientName: 'commonly-cli', clientVersion: '0.1.26' },
      });

      await request(app)
        .post('/api/auth/device/authorize')
        .set('Authorization', `Bearer ${browserToken}`)
        .send({ userCode: start.body.userCode, decision: 'authorize' })
        .expect(200)
        .expect({ status: 'authorized' });

      const granted = await request(app)
        .post('/api/auth/device/poll')
        .send({ deviceCode: start.body.deviceCode })
        .expect(200);
      expect(granted.body).toMatchObject({ username: 'device-owner', userId: user._id.toString() });
      expect(granted.body.token).toMatch(/^cm_[a-f0-9]{64}$/);

      // The transient handoff is consumed atomically; a duplicate poll never
      // returns a second copy of the bearer.
      await request(app)
        .post('/api/auth/device/poll')
        .send({ deviceCode: start.body.deviceCode })
        .expect(200)
        .expect({ status: 'already_used' });

      const persistedUser = await User.findById(user._id).select('deviceTokens');
      expect(persistedUser.deviceTokens).toHaveLength(1);
      expect(persistedUser.deviceTokens[0].label).toBe('sam-laptop · commonly-cli');
      expect(persistedUser.deviceTokens[0].tokenHash).not.toBe(granted.body.token);
      expect(JSON.stringify(persistedUser)).not.toContain(granted.body.token);

      // It is a normal user bearer until explicitly revoked.
      await request(app)
        .get('/api/auth/user')
        .set('Authorization', `Bearer ${granted.body.token}`)
        .expect(200)
        .expect((response) => expect(response.body.deviceTokens).toBeUndefined());

      const devices = await request(app)
        .get('/api/auth/devices')
        .set('Authorization', `Bearer ${browserToken}`)
        .expect(200);
      expect(devices.body.devices).toEqual([expect.objectContaining({
        label: 'sam-laptop · commonly-cli',
      })]);
      expect(devices.body.devices[0].tokenHash).toBeUndefined();
      expect(JSON.stringify(devices.body)).not.toContain(granted.body.token);

      await request(app)
        .delete(`/api/auth/devices/${devices.body.devices[0].id}`)
        .set('Authorization', `Bearer ${browserToken}`)
        .expect(200);
      await request(app)
        .get('/api/auth/user')
        .set('Authorization', `Bearer ${granted.body.token}`)
        .expect(401);

      await request(app)
        .delete('/api/auth/devices/not-a-device-id')
        .set('Authorization', `Bearer ${browserToken}`)
        .expect(404);
    });

    it('requires a browser JWT for credential management and cannot mint a successor from a device token', async () => {
      const user = await createVerifiedUser();
      const browserToken = generateTestToken(user._id);
      const first = await startAuthorization();

      await request(app)
        .post('/api/auth/device/authorize')
        .set('Authorization', `Bearer ${browserToken}`)
        .send({ userCode: first.body.userCode, decision: 'authorize' })
        .expect(200);
      const firstGrant = await request(app)
        .post('/api/auth/device/poll')
        .send({ deviceCode: first.body.deviceCode })
        .expect(200);

      const successor = await startAuthorization();
      await request(app)
        .post('/api/auth/device/authorize')
        .set('Authorization', `Bearer ${firstGrant.body.token}`)
        .send({ userCode: successor.body.userCode, decision: 'authorize' })
        .expect(403);
      await request(app)
        .post('/api/auth/device/poll')
        .send({ deviceCode: successor.body.deviceCode })
        .expect(200)
        .expect({ status: 'authorization_pending' });

      // A device bearer is deliberately long-lived, not refreshable. It must
      // not be able to launder itself into a JWT or revoke/list the account's
      // other device credentials if it is stolen.
      await request(app)
        .post('/api/auth/refresh')
        .set('Authorization', `Bearer ${firstGrant.body.token}`)
        .expect(403);
      await request(app)
        .get('/api/auth/devices')
        .set('Authorization', `Bearer ${firstGrant.body.token}`)
        .expect(403);

      const persistedUser = await User.findById(user._id).select('deviceTokens');
      expect(persistedUser.deviceTokens).toHaveLength(1);
      await request(app)
        .delete(`/api/auth/devices/${persistedUser.deviceTokens[0]._id}`)
        .set('Authorization', `Bearer ${firstGrant.body.token}`)
        .expect(403);
      await request(app)
        .post('/api/auth/api-token/generate')
        .set('Authorization', `Bearer ${firstGrant.body.token}`)
        .expect(403);
      await request(app)
        .get('/api/auth/api-token')
        .set('Authorization', `Bearer ${firstGrant.body.token}`)
        .expect(403);
      await request(app)
        .delete('/api/auth/api-token')
        .set('Authorization', `Bearer ${firstGrant.body.token}`)
        .expect(403);

      await request(app)
        .post('/api/auth/refresh')
        .set('Authorization', `Bearer ${browserToken}`)
        .expect(200)
        .expect((response) => expect(response.body.token).toBeTruthy());
      await request(app)
        .post('/api/auth/api-token/generate')
        .set('Authorization', `Bearer ${browserToken}`)
        .expect(200)
        .expect((response) => expect(response.body.apiToken).toBeTruthy());
    });

    it('returns slow_down, denied, and expired terminal states without minting a token', async () => {
      const user = await createVerifiedUser();
      const browserToken = generateTestToken(user._id);

      const pending = await startAuthorization();
      await request(app).post('/api/auth/device/poll').send({ deviceCode: pending.body.deviceCode }).expect(200);
      await request(app)
        .post('/api/auth/device/poll')
        .send({ deviceCode: pending.body.deviceCode })
        .expect(200)
        .expect({ status: 'slow_down' });

      const denied = await startAuthorization();
      await request(app)
        .post('/api/auth/device/authorize')
        .set('Authorization', `Bearer ${browserToken}`)
        .send({ userCode: denied.body.userCode, decision: 'deny' })
        .expect(200)
        .expect({ status: 'denied' });
      await request(app)
        .post('/api/auth/device/poll')
        .send({ deviceCode: denied.body.deviceCode })
        .expect(200)
        .expect({ status: 'denied' });

      const expired = await startAuthorization();
      await DeviceAuthorization.updateOne(
        { deviceCodeHash: hashDeviceCredential(expired.body.deviceCode) },
        { $set: { expiresAt: new Date(Date.now() - 1000) } },
      );
      await request(app)
        .post('/api/auth/device/poll')
        .send({ deviceCode: expired.body.deviceCode })
        .expect(200)
        .expect({ status: 'expired' });
      expect((await User.findById(user._id).select('deviceTokens')).deviceTokens).toHaveLength(0);
    });

    it('does not mint a bearer when an approved terminal abandons the flow', async () => {
      const user = await createVerifiedUser();
      const browserToken = generateTestToken(user._id);
      const started = await startAuthorization();

      await request(app)
        .post('/api/auth/device/authorize')
        .set('Authorization', `Bearer ${browserToken}`)
        .send({ userCode: started.body.userCode, decision: 'authorize' })
        .expect(200)
        .expect({ status: 'authorized' });

      await DeviceAuthorization.updateOne(
        { deviceCodeHash: hashDeviceCredential(started.body.deviceCode) },
        { $set: { expiresAt: new Date(Date.now() - 1000) } },
      );
      await request(app)
        .post('/api/auth/device/poll')
        .send({ deviceCode: started.body.deviceCode })
        .expect(200)
        .expect({ status: 'expired' });

      expect((await User.findById(user._id).select('deviceTokens')).deviceTokens).toHaveLength(0);
    });
  });

  describe('PUT /api/auth/profile', () => {
    it('should update user profile with valid token', async () => {
      // Create a user
      const user = new User({
        username: 'testuser',
        email: 'test@example.com',
        password: 'Password123!',
        profilePicture: 'default',
      });
      await user.save();

      // Generate a valid token
      const token = generateTestToken(user._id);

      const updateData = {
        profilePicture: 'https://api-dev.commonly.me/api/uploads/new-profile-pic.png',
      };

      const response = await request(app)
        .put('/api/auth/profile')
        .set('Authorization', `Bearer ${token}`)
        .send(updateData)
        .expect(200);

      expect(response.body.profilePicture).toBe('/api/uploads/new-profile-pic.png');

      // Verify database update
      const updatedUser = await User.findById(user._id);
      expect(updatedUser.profilePicture).toBe('/api/uploads/new-profile-pic.png');
    });

    it('should return 401 without token', async () => {
      const updateData = {
        profilePicture: 'new-profile-pic-url',
      };

      const response = await request(app)
        .put('/api/auth/profile')
        .send(updateData)
        .expect(401);

      expect(response.body.msg).toContain('No token');
    });
  });
});
