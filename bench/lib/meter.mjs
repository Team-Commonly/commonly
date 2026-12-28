// Reads the token counts out of a model service's reply while the reply passes
// by, whole or as a stream of events.
import { readUsage } from './usage.mjs';

export function meterFor(provider) {
  const decoder = new TextDecoder();
  let text = '';
  let usage = null;
  let error = null;
  let finished = false;

  function see(event) {
    const failure = event.error ?? event.response?.error ?? (event.type === 'error' ? event : null);
    if (failure) error = failure.message ?? failure.type ?? 'error';
    if (provider === 'openai') {
      usage = (event.response ?? event).usage ?? usage;
      finished ||= ['response.completed', 'response.incomplete', 'response.failed'].includes(event.type);
      return;
    }
    if (event.type === 'message_start') {
      // The output count here is a placeholder. The real one comes at the end.
      const { output_tokens: _, ...start } = event.message.usage;
      usage = start;
    } else if (event.usage) usage = { ...usage, ...event.usage };
    finished ||= event.type === 'message_stop';
  }

  function parse(line) {
    if (!line.startsWith('data:')) return;
    // Nearly every event is a bit of text. Only these can carry a count, an
    // error or the end.
    if (!/"usage"|"error"|"message_stop"|"response\.(completed|incomplete|failed)"/.test(line)) return;
    see(JSON.parse(line.slice(5)));
  }

  return {
    // One piece of a stream.
    feed(chunk) {
      text += decoder.decode(chunk, { stream: true });
      const lines = text.split(/\r?\n/);
      text = lines.pop();
      lines.forEach(parse);
    },
    // A whole reply.
    body(data) {
      see(JSON.parse(data));
      finished = true;
    },
    result: () => ({ counts: readUsage(provider, usage), finished, ...(error && { error }) }),
  };
}
