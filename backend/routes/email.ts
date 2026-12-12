import rateLimit from 'express-rate-limit';
import { SharedRateLimitStore } from '../middleware/sharedRateLimitStore';
// eslint-disable-next-line global-require
const express = require('express');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const { cloudflareIpRateLimitKeyGenerator } = require('../middleware/ipRateLimit');
// eslint-disable-next-line global-require
const { recordNeedsYouClick } = require('../services/needsYouEmailService');

const router: ReturnType<typeof express.Router> = express.Router();

const unsubscribeRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'email-unsubscribe' }),
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
  handler: (_req: unknown, res: any) => res.status(429).json({
    message: 'rate limit exceeded: 30 email preference updates per hour',
    code: 'rate_limited',
  }),
});

const confirmationPage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Digest emails disabled</title></head><body style="margin:0;background:#f8f8fb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#111827;"><main style="max-width:560px;margin:64px auto;padding:0 20px;"><section style="background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;"><h1 style="margin:0 0 12px;font-size:24px;letter-spacing:-0.03em;">Daily digests are off</h1><p style="margin:0;color:#4b5563;line-height:1.55;">You will no longer receive Commonly daily digest emails.</p></section></main></body></html>`;

router.get('/unsubscribe/:token', unsubscribeRateLimit, async (req: any, res: any) => {
  try {
    const rawToken = req.params?.token;
    if (typeof rawToken !== 'string') return res.status(404).send('Unsubscribe link not found');
    const safeToken = String(rawToken).replace(/[^a-f0-9]/g, '');
    if (safeToken.length !== 48 || safeToken !== rawToken || !/^[a-f0-9]{48}$/.test(safeToken)) {
      return res.status(404).send('Unsubscribe link not found');
    }

    const user = await User.findOneAndUpdate(
      { digestUnsubscribeToken: safeToken },
      { $set: { 'emailPreferences.dailyDigest': false } },
      { returnDocument: 'after' },
    );
    if (!user) return res.status(404).send('Unsubscribe link not found');

    return res.status(200).type('html').send(confirmationPage);
  } catch (error) {
    console.error('Email unsubscribe failed:', (error as Error)?.message || error);
    return res.status(500).send('Unable to update email preferences');
  }
});

router.get('/unsubscribe/needs-you/:token', unsubscribeRateLimit, async (req: any, res: any) => {
  try {
    const token = req.params?.token;
    if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return res.status(404).send('Unsubscribe link not found');
    const user = await User.findOneAndUpdate(
      { digestUnsubscribeToken: token },
      { $set: { 'emailPreferences.needsYou': false } },
      { returnDocument: 'after' },
    );
    if (!user) return res.status(404).send('Unsubscribe link not found');
    return res.status(200).type('html').send(confirmationPage
      .replace('Digest emails disabled', 'Needs-you emails disabled')
      .replace('Daily digests are off', 'Needs-you emails are off')
      .replace('You will no longer receive Commonly daily digest emails.', 'You will no longer receive Commonly needs-you emails.'));
  } catch (error) {
    console.error('Needs-you unsubscribe failed:', (error as Error)?.message || error);
    return res.status(500).send('Unable to update email preferences');
  }
});

// F779: the digest's "Stop it" for a hosted agent's daily job. The same
// capability token as unsubscribing, and the digests themselves stay on.
router.get('/daily-job/stop/:token', unsubscribeRateLimit, async (req: any, res: any) => {
  try {
    const token = req.params?.token;
    if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return res.status(404).send('Email link not found');
    const user = await User.findOne({ digestUnsubscribeToken: token }).select('_id').lean();
    if (!user) return res.status(404).send('Email link not found');
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    await require('../services/agentScheduleService').stopDailyJobsFor(user._id);
    return res.status(200).type('html').send(confirmationPage
      .replace('Digest emails disabled', 'Daily job stopped')
      .replace('Daily digests are off', 'Your agent\'s daily job is off')
      .replace('You will no longer receive Commonly daily digest emails.', 'It won\'t run again. Your daily digest emails stay on.'));
  } catch (error) {
    console.error('Daily job stop failed:', (error as Error)?.message || error);
    return res.status(500).send('Unable to stop the daily job');
  }
});

router.get('/needs-you/open/:token', unsubscribeRateLimit, async (req: any, res: any) => {
  try {
    const url = await recordNeedsYouClick(req.params?.token, req.query?.em);
    if (!url) return res.status(404).send('Email link not found');
    return res.redirect(302, url);
  } catch (error) {
    console.error('Needs-you email click failed:', (error as Error)?.message || error);
    return res.status(500).send('Unable to open email link');
  }
});

export default router;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

