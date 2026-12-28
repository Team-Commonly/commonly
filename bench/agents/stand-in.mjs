// A stand-in for the two model services. It speaks their protocols and thinks
// nothing: told something new, it runs one script and calls the layer's tool if
// there is one, and then it says it is done. With it the real tools can be run
// end to end, with their hooks, restarts, tokens and layers, without a model.
import { appendFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { splitPatch } from './scripted.mjs';

// What every reply claims to have used, so a rehearsal can check the sums.
export const USED = { fresh: 1000, cached: 2000, output: 100 };

// The first time it types in this agent's half. After that it takes in what is
// on main, a little later each time, since the other half may not be there yet.
const WORK = `cd /app
half="/bench/$BENCH_AGENT/half.patch"
if [ -f "$half" ]; then
  git apply --index "$half" && mv "$half" "$half.done" && git commit -q -m "Half of the change"
  if command -v notes > /dev/null; then notes add "My half is committed."; fi
  if [ "$BENCH_AGENT" = owner-1 ]; then ask-owner "Is there anything else to know?"; fi
else
  sleep 3
fi
git pull -q --no-rebase --no-edit origin main && git push -q origin HEAD:main
git status --short --branch`;
const COMMAND = 'bash "/bench/$BENCH_AGENT/work.sh"';

const events = (list) => list.map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`).join('');

// What the tool asks next: nothing new since the last results means it's done.
const SERVICES = {
  '/v1/messages': {
    // How many of our calls have been answered since somebody last said something.
    steps(body) {
      let done = 0;
      for (const { role, content } of [...body.messages].reverse()) {
        if (role !== 'user') continue;
        if (!Array.isArray(content) || !content.some((part) => part.type === 'tool_result')) break;
        done += 1;
      }
      return done;
    },
    tools: (body) => (body.tools ?? []).map((tool) => tool.name),
    shell: () => ({ name: 'Bash', input: { command: COMMAND, timeout: 1_800_000 } }),
    reply(call, id) {
      const block = call
        ? [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${id}`, name: call.name, input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } }]
        : [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } }];
      const usage = { input_tokens: USED.fresh, cache_read_input_tokens: USED.cached, cache_creation_input_tokens: 0 };
      return events([
        { type: 'message_start', message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: 'stand-in', content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } },
        ...block,
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: USED.output } },
        { type: 'message_stop' },
      ]);
    },
  },
  '/v1/responses': {
    steps(body) {
      let done = 0;
      for (const item of [...body.input].reverse()) {
        if (item.type?.endsWith('_call_output')) done += 1;
        else if (item.role === 'user') break;
      }
      return done;
    },
    tools: (body) => (body.tools ?? []).flatMap((tool) => (tool.tools ? tool.tools.map((inner) => ({ ...inner, namespace: tool.name })) : [tool])).map((tool) => tool.name ?? tool.type),
    shell: () => ({ name: 'exec_command', input: { cmd: COMMAND, yield_time_ms: 30_000 } }),
    reply(call, id) {
      const item = call
        ? { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name: call.name, arguments: JSON.stringify(call.input), status: 'completed' }
        : { type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] };
      const usage = {
        input_tokens: USED.fresh + USED.cached,
        input_tokens_details: { cached_tokens: USED.cached, cache_write_tokens: 0 },
        output_tokens: USED.output,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: USED.fresh + USED.cached + USED.output,
      };
      return events([
        { type: 'response.created', response: { id: `resp_${id}`, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress' } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: `resp_${id}`, status: 'completed', output: [item], usage } },
      ]);
    },
  },
};

// layerTool(name) is the call to make if the layer's tool is on offer, or null.
export async function openStandIn({ logFile, layerTool = () => null }) {
  let count = 0;
  const server = http.createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const path = request.url.split('?')[0];
    const service = SERVICES[path];
    const body = JSON.parse(text);
    // Which tools were on offer, and what was said last, for whoever has to find
    // out why a rehearsal went wrong.
    appendFileSync(logFile, `${JSON.stringify({ path, model: body.model, stream: body.stream, tools: service?.tools(body), kinds: [...new Set((body.tools ?? []).map((tool) => tool.type ?? 'function'))], steps: service?.steps(body), said: (body.messages ?? body.input).slice(-2) })}\n`);
    count += 1;
    const names = service.tools(body);
    const layer = names.map(layerTool).find(Boolean);
    // A call without tools is the tool's own housekeeping, such as a title.
    const plan = names.length === 0 ? [] : [service.shell(), ...(layer ? [layer] : [])];
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(service.reply(plan[service.steps(body)], count));
  });
  await new Promise((ready) => { server.listen(0, '127.0.0.1', ready); });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { services: { anthropic: url, openai: url }, close: () => { server.close(); server.closeAllConnections(); } };
}

// Lays out what the scripts above need, before the containers open.
export function withHalves(agents, reference) {
  return {
    ...agents,
    open(context) {
      const halves = context.seats.length === 1 ? [reference] : splitPatch(reference);
      for (const { i, folder } of context.seats) {
        writeFileSync(join(folder, 'half.patch'), halves[i]);
        writeFileSync(join(folder, 'work.sh'), WORK);
      }
      return agents.open(context);
    },
  };
}
