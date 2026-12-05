import { installedCliVersion } from './update-check.js';

// F693: setup that stops before `commonly login` reaches nothing on the server,
// so the page that gave a person the line couldn't tell a computer with no Node
// from one waiting on the sign-in. The line now carries a code the page minted
// (`daemon setup --code`), and setup tells the page each stage it reaches and
// why it stopped, against that code, with no key.
//
// Fixed values only: a stage, a reason from the server's list (only with
// `stopped`), the platform and Node's major version. No hostname, path or
// message. Any DO_NOT_TRACK value but 0/false, or COMMONLY_TELEMETRY=0, turns
// it off. Reports go one at a time, in order, and never throw; each gives up
// after `timeoutMs`, so a slow instance can't hold setup up.
export const SETUP_CODE_PATTERN = /^[A-Za-z0-9_-]{16}$/;

const switchedOff = (env) => {
  const dnt = String(env.DO_NOT_TRACK || '').trim().toLowerCase();
  return (dnt && dnt !== '0' && dnt !== 'false') || env.COMMONLY_TELEMETRY === '0';
};

// Returns report(stage, reason?) plus report.flush(), which resolves once every
// report sent so far has settled. With no usable code it returns a no-op.
export const createSetupReporter = ({
  instanceUrl,
  code,
  env = process.env,
  platform = process.platform,
  nodeVersion = process.version,
  fetchImpl = globalThis.fetch,
  timeoutMs = 3000,
  version = installedCliVersion,
} = {}) => {
  const base = String(instanceUrl || '').replace(/\/+$/, '');
  if (!base || !SETUP_CODE_PATTERN.test(String(code || '')) || switchedOff(env) || typeof fetchImpl !== 'function') {
    return Object.assign(() => {}, { flush: async () => {} });
  }
  const nodeMajor = Number.parseInt(String(nodeVersion).replace(/^v/, ''), 10);
  let userAgent = 'commonly-cli';
  try { userAgent = `commonly-cli/${version() || '0'}`; } catch { /* the bare name will do */ }

  async function send(stage, reason) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${base}/api/machines/setup-report`, {
        method: 'POST',
        // A non-default User-Agent: Cloudflare refuses some library defaults.
        headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent },
        body: JSON.stringify({
          code,
          stage,
          ...(reason ? { reason } : {}),
          platform,
          ...(Number.isFinite(nodeMajor) ? { nodeMajor } : {}),
        }),
        signal: controller.signal,
      });
      // The answer is a 204 and nothing in it is read. Cancel the body so a
      // reply that stalls after its headers can't hold the connection open
      // past the timeout; the cancel isn't awaited, so it can't hold setup.
      Promise.resolve(response?.body?.cancel?.()).catch(() => {});
    } catch {
      // The page goes without this stage; setup goes on.
    } finally {
      clearTimeout(timer);
    }
  }

  let queue = Promise.resolve();
  const report = (stage, reason) => {
    queue = queue.then(() => send(stage, reason)).catch(() => {});
  };
  report.flush = () => queue;
  return report;
};
