import express from 'express';
import { createHash } from 'crypto';
import rateLimit from 'express-rate-limit';
import { cloudflareIpRateLimitKeyGenerator } from '../middleware/ipRateLimit';
import { Types } from 'mongoose';
import {
  listMachinesForOwner,
  getMachineForDaemon,
  recordMachineHeartbeat,
  registerMachine,
  removeMachine,
} from '../services/machineService';
import daemonAuth, { DaemonAuthedRequest } from '../middleware/daemonAuth';
import { createRateLimitRejectionLog } from '../utils/rateLimitLog';
import { DUPLICATE_DAEMON_429_ERROR, win32RegistrationRefusal } from '../utils/daemonDuplicates';
import {
  currentSetupCode, normalizeSetupReport, recordSetupReport, setupReportsFor,
} from '../services/daemonSetupCode';
import { SETUP_CODE_STORE_UNAVAILABLE } from '../repositories/daemonSetupCodeRepository';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const auth = require('../middleware/auth');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Machine = require('../models/Machine');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { markByoDaemonRegistered } = require('../services/onboardingMarks');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { recordByoEvent, daemonRegisteredKey } = require('../services/byoTelemetry');

const router = express.Router();

// Keep every machine lifecycle endpoint bounded. Importing rateLimit directly
// makes this route family visible to CodeQL's missing-rate-limit check.
// F631: a rejection names its client in the log, once per key per minute.
const logMachineRejection = createRateLimitRejectionLog('machine');

const machineRateLimit = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: { get?: (header: string) => string | undefined; ip?: string }) => {
    const authHeader = req.get?.('authorization');
    if (authHeader) {
      return `tok:${createHash('sha256').update(authHeader).digest('hex').slice(0, 16)}`;
    }
    return cloudflareIpRateLimitKeyGenerator(req as never);
  },
  handler: (req: express.Request, res: express.Response) => {
    logMachineRejection(req);
    // F637: the heartbeat is what a daemon polls; old CLIs print `error` first.
    const heartbeat = req.method === 'POST' && req.route?.path === '/:id/heartbeat';
    res.status(429).json({
      message: 'rate limit exceeded: 60 machine requests per 60s',
      ...(heartbeat ? { error: DUPLICATE_DAEMON_429_ERROR } : {}),
    });
  },
});

type AuthReq = express.Request & { user?: { id?: string } };

router.post('/', machineRateLimit, auth, async (req: AuthReq, res: express.Response) => {
  try {
    const ownerUserId = req.user?.id;
    if (!ownerUserId) return res.status(401).json({ message: 'Unauthorized' });
    // F637: a Windows CLI old enough to pile up daemons is refused here, once
    // DAEMON_MIN_CLI_VERSION_WIN32 is set. This is the path an old daemon
    // takes to come back after its key is revoked.
    const tooOld = win32RegistrationRefusal(req.body?.host);
    if (tooOld) return res.status(400).json({ message: tooOld });
    const { machine, token } = await registerMachine({
      ownerUserId,
      name: req.body?.name,
      deviceTokenHash: req.deviceTokenHash,
      host: req.body?.host,
    });
    // First registration per person only, so a second machine writes nothing.
    // The funnel row ends after 90 days, so the account's mark, read before it
    // is set here, is what says "first". Written after success, so a failed
    // register records nothing; if the mark can't be read, no row is written.
    const first = await User.findById(ownerUserId).select('onboarding.byoDaemonRegisteredAt').lean()
      .then((owner: { onboarding?: { byoDaemonRegisteredAt?: Date } } | null) => !owner?.onboarding?.byoDaemonRegisteredAt)
      .catch(() => false);
    markByoDaemonRegistered(ownerUserId);
    if (first) await recordByoEvent(ownerUserId, 'daemon-registered', {}, daemonRegisteredKey(ownerUserId));
    // The raw daemon credential is intentionally only ever returned here.
    return res.status(201).json({ machine, daemonToken: token });
  } catch (error) {
    const message = (error as Error).message;
    if (message.startsWith('Machine name') || message.startsWith('Machine limit')) {
      return res.status(400).json({ message });
    }
    if (message === 'Device token revoked during machine registration') {
      return res.status(401).json({ message: 'Device token revoked' });
    }
    if (message === 'Machine removed during registration') {
      return res.status(409).json({ message: 'Machine removed during registration' });
    }
    console.error('Error registering machine:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

router.post(
  '/:id/heartbeat',
  machineRateLimit,
  daemonAuth('machine:heartbeat'),
  async (req: DaemonAuthedRequest, res: express.Response) => {
    try {
      const { id } = req.params;
      if (!Types.ObjectId.isValid(id)) return res.status(400).json({ message: 'Invalid machine id' });
      // The shared daemon middleware exposes only credential-derived machine
      // context. Resolve the actual row through all three identifiers, so a
      // bearer cannot stamp another machine by swapping the path id.
      const machine = await Machine.findOne({
        _id: id,
        machineId: req.machine?.machineId,
        ownerUserId: req.machine?.ownerUserId,
      });
      if (!machine) return res.status(403).json({ message: 'Access denied' });
      const recorded = await recordMachineHeartbeat(
        machine, req.body?.agents, req.body?.runtimeInventory, req.body?.sandbox, req.body?.host,
      );
      // Removed between the read above and the write: same answer as a missing machine.
      if (!recorded) return res.status(403).json({ message: 'Access denied' });
      return res.json({ machine: recorded });
    } catch (error) {
      console.error('Error recording machine heartbeat:', error);
      return res.status(500).json({ message: 'Server error' });
    }
  },
);

router.get('/', machineRateLimit, auth, async (req: AuthReq, res: express.Response) => {
  try {
    const ownerUserId = req.user?.id;
    if (!ownerUserId) return res.status(401).json({ message: 'Unauthorized' });
    return res.json(await listMachinesForOwner(ownerUserId));
  } catch (error) {
    console.error('Error listing machines:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// A daemon can read only its own machine view. This avoids coupling daemon
// status to a renewable human JWT or exposing the owner's other machines.
router.get('/me', machineRateLimit, daemonAuth('machine:read'), async (req: DaemonAuthedRequest, res: express.Response) => {
  try {
    const machine = await getMachineForDaemon({
      machineId: req.machine!.machineId,
      ownerUserId: req.machine!.ownerUserId,
    });
    if (!machine) return res.status(404).json({ message: 'Machine not found' });
    return res.json({ machine });
  } catch (error) {
    console.error('Error reading daemon machine:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// F693: the code the "Add a computer" line carries, so setup can say how far
// it got before it has signed in. One per person for a day.
router.post('/setup-code', machineRateLimit, auth, async (req: AuthReq, res: express.Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    return res.json({ code: await currentSetupCode(userId) });
  } catch (error) {
    // An instance without Postgres has no setup codes; the page keeps the plain line.
    if ((error as { code?: string })?.code === SETUP_CODE_STORE_UNAVAILABLE) {
      return res.status(503).json({ code: SETUP_CODE_STORE_UNAVAILABLE });
    }
    console.error('Error minting a setup code:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

router.get('/setup-code/:code', machineRateLimit, auth, async (req: AuthReq, res: express.Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    const reports = await setupReportsFor(userId, req.params.code);
    if (!reports) return res.status(404).json({ message: 'Setup code not found' });
    return res.json({ reports });
  } catch (error) {
    console.error('Error reading setup reports:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// `daemon setup --code` reports here before it has any key, so this takes no
// auth: fixed stages and reasons only, against a code the page minted. It
// answers 204 before the write, so neither the answer nor its timing says
// whether a code exists. Anyone holding a code can write its reports; they
// can only ever be one of the fixed values, which the page words itself.
const setupReportRateLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (req: express.Request) => cloudflareIpRateLimitKeyGenerator(req as never),
  handler: (_req: express.Request, res: express.Response) => res.status(429).json({ code: 'rate_limited' }),
});

router.post('/setup-report', setupReportRateLimit, async (req: express.Request, res: express.Response) => {
  const parsed = normalizeSetupReport(req.body);
  res.status(204).end();
  if (!parsed) return;
  try {
    await recordSetupReport(parsed.code, parsed.report);
  } catch (error) {
    console.warn('[setup-report] write failed:', (error as Error)?.message);
  }
});

router.delete('/:id', machineRateLimit, auth, async (req: AuthReq, res: express.Response) => {
  try {
    const { id } = req.params;
    if (!Types.ObjectId.isValid(id)) return res.status(400).json({ message: 'Invalid machine id' });
    const actorUserId = req.user?.id;
    if (!actorUserId) return res.status(401).json({ message: 'Unauthorized' });
    const caller = await User.findById(actorUserId).select('role').lean();
    const result = await removeMachine({
      machineDbId: id,
      actorUserId,
      isAdmin: caller?.role === 'admin',
    });
    if (result === 'not_found') return res.status(404).json({ message: 'Machine not found' });
    if (result === 'forbidden') return res.status(403).json({ message: 'Access denied' });
    return res.json({ success: true });
  } catch (error) {
    console.error('Error removing machine:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;
export {};
