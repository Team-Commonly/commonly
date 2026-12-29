/**
 * Error text a model provider or its CLI printed, kept out of everything that
 * is shown, stored or sent.
 *
 * That text is written by someone else and can repeat what the turn was given,
 * so an error built from it carries only a fixed line and the status code. The
 * retry class and the pod's fixed notices still depend on the wording, so the
 * text stays readable in this process, by `failureMessage` alone. It is never a
 * property of the error: printing, serialising or copying one can't show it.
 */
import { describeUpstreamRefusal } from './upstream-refusal.js';
import { REPORTED_PROVIDER_CODES } from './turn-report.js';

const texts = new WeakMap();

/** What the failure said, for classifying it. Never log, post or send this. */
export const failureMessage = (error) => texts.get(error) ?? error?.message;

/** Whether this error's text is withheld, so nothing quoted from it may be shown either. */
export const isWithheld = (error) => texts.has(error);

/**
 * `error` with `line` as its message, its fields kept, and its own message
 * readable only through `failureMessage`. A new Error: the old one's stack
 * begins with the text. A provider code we don't know is text too, so it goes.
 */
export const withholdProviderText = (error, line) => {
  const shown = Object.assign(new Error(line), error);
  if (!REPORTED_PROVIDER_CODES.includes(shown.providerCode)) delete shown.providerCode;
  texts.set(shown, failureMessage(error));
  return shown;
};

/** How a process ended, in fixed words: a killed one has no exit code. */
export const howItEnded = (code, signal) => (
  Number.isInteger(code) ? `exited with code ${code}` : `was stopped by ${signal || 'a signal'}`
);

/** A refused model route as an Error whose message names the status alone. */
export const refusedRoute = (upstream) => withholdProviderText(
  new Error(describeUpstreamRefusal(upstream)),
  describeUpstreamRefusal({ status: upstream?.status }),
);
