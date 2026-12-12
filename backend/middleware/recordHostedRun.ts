import { NextFunction, Response } from 'express';
import User from '../models/User';
import { HOSTED_RUN_FROM, recordByoEvent } from '../services/byoTelemetry';
import { usageAllowed } from '../services/usageEvents';
import { installRefusalReason } from './logAgentInstallRefusal';

type Stage = 'install' | 'provision';

/**
 * F630: what became of a "Run it here" press, written by the routes that answer
 * it. Without it, a press that was refused and a press that never happened
 * looked the same, and telling them apart took a log read. It is operational
 * state, like seat-registered, so it never depends on the page or on the
 * analytics switch (that switch governs the page's own steps). Each row keeps
 * a fixed step name, the stage and the refusal's code, and nothing the request
 * named: no agent, pod or token.
 *
 * - install: only a hosted install is a press. `hosted-run-pressed` on arrival,
 *   then `hosted-run-installed`, or `hosted-run-failed` with the install's code.
 *   The pressed row keeps which button sent it (`from`) only where the page's
 *   usage events are allowed: that label is page analytics, not the outcome,
 *   so DNT, GPC, a person's off switch and a region's off default drop it.
 * - provision: `hosted-run-started`, or `hosted-run-failed` with its code.
 *
 * Mounted after auth: a request refused before it (no session, rate limit)
 * leaves no row. A request the client drops before the answer is written gets
 * no outcome row, so the press stands alone.
 */
// The label follows the same gate as /api/stats/ui-event. A failed read keeps
// the press and drops the label.
const labelAllowed = async (req: any, userId: string): Promise<boolean> => {
  try {
    const user = await User.findById(userId).select('preferences').lean() as { preferences?: { usageEvents?: unknown } } | null;
    return usageAllowed(req, user?.preferences?.usageEvents);
  } catch {
    return false;
  }
};

export const recordHostedRun = (stage: Stage) => async (req: any, res: Response, next: NextFunction): Promise<void> => {
  const userId = req.userId ? String(req.userId) : null;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (!userId || (stage === 'install' && body.config?.runtime?.runtimeType !== 'hosted')) {
    next();
    return;
  }
  if (stage === 'install') {
    const from = typeof body.hostedRunFrom === 'string' && HOSTED_RUN_FROM.has(body.hostedRunFrom)
      ? body.hostedRunFrom : null;
    // Decided before the install runs, so the press is written first.
    const keepFrom = Boolean(from) && await labelAllowed(req, userId);
    void recordByoEvent(userId, 'hosted-run-pressed', keepFrom ? { from } : {});
  }
  let code: string | null = null;
  const originalJson = res.json.bind(res);
  res.json = ((payload: unknown) => {
    if (code === null && res.statusCode >= 400) {
      code = installRefusalReason(payload && typeof payload === 'object' ? payload : {}, res.statusCode);
    }
    return originalJson(payload);
  }) as Response['json'];
  res.once('finish', () => {
    if (res.statusCode < 400) {
      void recordByoEvent(userId, stage === 'install' ? 'hosted-run-installed' : 'hosted-run-started');
      return;
    }
    void recordByoEvent(userId, 'hosted-run-failed', { stage, code: code || `http_${res.statusCode}` });
  });
  next();
};
