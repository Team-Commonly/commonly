'use strict';

// The smallest server that answers every probe the way the spec says, for the
// CLI tests. `breaks` turns off one rule at a time, so a test can show that
// the check notices.

const http = require('node:http');

const TOKEN = 'cm_agent_stub_token_for_tests';
const POD = 'pod-1';
const CLAIMABLE = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const isEventId = (id) => /^[a-fA-F0-9]{24}$/.test(id);
const isPairList = (events) => Array.isArray(events) && events.length >= 1 && events.length <= 50
  && events.every((pair) => pair && isEventId(pair.eventId) && typeof pair.deliveryId === 'string' && pair.deliveryId);

function startStub({ breaks = [], memory = 'stub memory' } = {}) {
  const broken = new Set(breaks);
  const state = { memory, claimed: false, requests: [] };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://stub');
      const body = raw ? JSON.parse(raw) : {};
      state.requests.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization });
      const send = (status, value) => {
        if (value === undefined) {
          res.writeHead(status);
          res.end();
          return;
        }
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };

      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        if (broken.has('auth-open')) return send(200, { events: [] });
        return send(401, { message: 'Missing or unknown agent token' });
      }
      const route = `${req.method} ${url.pathname.replace(/^\/api\/agents\/runtime/, '')}`;
      let match;

      if (route === 'GET /events') {
        if (state.claimed) return send(200, { events: [] });
        state.claimed = true;
        return send(200, { events: [{ _id: CLAIMABLE, type: 'chat.mention', payload: { deliveryId: 'd-1' } }] });
      }
      if (route === 'POST /events/release' || route === 'POST /events/renew') {
        if (!isPairList(body.events) && !(broken.has('renew-empty') && route.endsWith('renew'))) {
          return send(400, { message: 'events requires 1-50 eventId/deliveryId pairs' });
        }
        const pairs = body.events || [];
        if (route.endsWith('renew')) return send(200, { renewed: [] });
        const released = pairs.filter((pair) => pair.eventId === CLAIMABLE && pair.deliveryId === 'd-1')
          .map((pair) => pair.eventId);
        if (released.length) state.claimed = false;
        return send(200, broken.has('release-shape') ? { released } : { released, atCeiling: [] });
      }
      if ((match = route.match(/^POST \/events\/([^/]+)\/ack$/))) {
        if (broken.has('ack-204')) return send(204);
        if (!isEventId(decodeURIComponent(match[1]))) return send(400, { code: 'invalid_event_id', message: 'Invalid event ID' });
        return send(200, { success: true });
      }
      if (route === 'GET /memory') {
        // The token sits where a 160-character cut would split it.
        if (broken.has('echo-token')) return send(500, { message: `${'x'.repeat(125)} bad token ${TOKEN}` });
        // The same, with the token's first letter JSON-escaped: the raw text
        // doesn't hold the token, and the decoded message does.
        if (broken.has('echo-token-escaped')) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(`{"message":"${'x'.repeat(125)} bad token \\u${TOKEN.charCodeAt(0).toString(16).padStart(4, '0')}${TOKEN.slice(1)}"}`);
          return undefined;
        }
        return send(200, broken.has('memory-shape') ? { sections: {} } : { content: state.memory });
      }
      if (route === 'PUT /memory') {
        if (typeof body.content !== 'string') return send(400, { message: 'must provide content or sections' });
        if (!broken.has('memory-lost')) state.memory = body.content;
        else state.memory = '';
        return send(200, { ok: true });
      }
      if (route === 'POST /memory/sync') {
        if (body.sections === undefined) return send(400, { message: 'sections is required' });
        return send(200, { ok: true });
      }
      if ((match = route.match(/^(GET|POST) \/pods\/([^/]+)\/(messages|context|catch-up)$/))) {
        const [, method, podId, what] = match;
        if (decodeURIComponent(podId) !== POD) return send(403, { message: 'Agent token not authorized for this pod' });
        if (what === 'messages' && method === 'GET') {
          const unknown = [...url.searchParams.keys()].filter((key) => !['limit', 'before', 'threadRootId'].includes(key));
          if (unknown.length) return send(400, { code: 'unsupported_query_parameters', message: 'Unsupported query parameter' });
          return send(200, { messages: [], hasMore: false });
        }
        if (what === 'messages' && method === 'POST') {
          if (body.messageType !== undefined && body.messageType !== 'text' && body.messageType !== 'card') {
            return send(400, { code: 'invalid_ui_card', message: 'Agent messageType must be text or card' });
          }
          if (body.messageType === 'card' && !body.payload) return send(400, { code: 'invalid_ui_card', message: 'UI card payload must be an object' });
          if (!body.content) {
            if (broken.has('post-empty')) return send(200, { success: true, message: { id: '1', content: '' } });
            return send(200, { success: true, skipped: true, posted: false, reason: 'silent_or_empty' });
          }
          return send(200, { success: true, message: { id: '2', content: body.content } });
        }
        if (what === 'catch-up') {
          if (body.confirmSkipHistory !== true) return send(400, { message: 'Catch-up requires confirmSkipHistory:true' });
          return send(200, { messages: [], catchUp: { skippedCount: 0 } });
        }
        if (what === 'context' && method === 'GET') {
          return send(200, { pod: { id: POD }, members: [], recentMessages: [], contextBudget: { applied: false, source: 'unconfigured' } });
        }
      }
      return send(404, { message: `no route ${route}` });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        state,
        close: () => new Promise((done) => { server.close(done); }),
      });
    });
  });
}

module.exports = { startStub, TOKEN, POD };
