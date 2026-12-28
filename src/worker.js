export { Investigator } from './analyst.js';
import { DurableObject } from 'cloudflare:workers';
import { atx, xjwt, keys } from './tokens.js';
import { initial, status, apply } from './policy.js';
import { explain, summary, probe } from './chat.js';

const options = { headers: { 'Cache-Control': 'no-store' } };
const json = (body, code = 200) => Response.json(body, { ...options, status: code });
const now = () => Math.floor(Date.now() / 1000);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (
      request.method !== 'POST' ||
      request.headers.get('origin') !== url.origin ||
      request.headers.get('content-type') !== 'application/json'
    ) {
      return json({ error: 'Use same-origin JSON POST.' }, 403);
    }
    const session = request.headers.get('cookie')?.match(/(?:^|; *)trace=([a-f0-9-]{36})(?:;|$)/)?.[1];
    const id = session || crypto.randomUUID();
    if (!session && url.pathname !== '/api/state') return json({ error: 'Reload to start a case.' }, 401);
    const durable = env.CASES.get(env.CASES.idFromName(id));
    const response = await durable.fetch(request);
    if (session) return response;
    const copy = new Response(response.body, response);
    copy.headers.append(
      'Set-Cookie',
      'trace=' +
        id +
        '; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400' +
        (url.protocol === 'https:' ? '; Secure' : ''),
    );
    return copy;
  },
};

export class TraceCase extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.kv = ctx.storage.kv;
    this.sql = ctx.storage.sql;
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, ts INTEGER, actor TEXT, flow TEXT, action TEXT, detail TEXT)',
    );
    this.pairs = Promise.all(
      ['github', 'enterprise', 'key1', 'key2'].map(async (name) => [name, await keys()]),
    ).then(Object.fromEntries);
    this.seen = new Set();
    this.token = null;
  }

  async alarm() {
    this.ctx.storage.deleteAll();
    this.token = null;
    this.seen.clear();
  }

  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (!['/api/state', '/api/chat', '/api/action', '/api/reset'].includes(path))
      return json({ error: 'Unknown route.' }, 404);
    let body;
    try {
      const input = await req.text();
      if (input.length > 2048) return json({ error: 'Request too large.' }, 413);
      body = JSON.parse(input);
    } catch {
      return json({ error: 'Expected JSON.' }, 400);
    }
    const { actor, flow, action, message, revision, requestId } = body || {};
    if (!['sam', 'jordan'].includes(actor) || !['atx', 'xjwt'].includes(flow))
      return json({ error: 'Select a demo identity and scenario.' }, 400);
    const state = this.kv.get('case') || initial();
    const version = state.revision;
    const time = now();
    const phase = status(state, time);
    const view = () => ({
      revision: state.revision,
      grant: state.grant,
      phase: status(state, now()),
      generation: state.generation,
      bound: state.bound,
      traces: state.traces,
      history: state.history,
      checks: state.checks,
      ai: !!this.env.AI,
      audit: [...this.sql.exec('SELECT * FROM events ORDER BY id DESC LIMIT 40')],
    });
    if (path === '/api/state' && state.traces.atx) return json(view());
    if (path !== '/api/state' && revision !== version)
      return json({ error: 'Case changed. Review the latest decision and try again.' }, 409);
    const pair = await this.pairs;
    let detail,
      question,
      event,
      reset = false;
    let agentTools = [];
    let nextToken = this.token;
    const checked = new Set();
    async function deploy(environment = 'staging') {
      checked.add('atx');
      state.traces.atx = { ...(await atx(state.grant, time, environment, pair)), time, environment };
    }
    const checkout = async () => {
      const cached =
        nextToken?.exp > time && nextToken.bound === state.bound ? nextToken.value : undefined;
      if (this.seen.size >= 500) this.seen.clear();
      const { token, ...trace } = await xjwt(
        pair,
        time,
        state.generation,
        state.bound,
        this.seen,
        crypto.randomUUID(),
        cached,
      );
      nextToken = { value: token, bound: state.bound, exp: trace.claims.exp };
      checked.add('xjwt');
      state.traces.xjwt = { ...trace, time };
    };
    if (path === '/api/reset' || path === '/api/state') {
      Object.assign(state, initial());
      reset = true;
      nextToken = null;
      await deploy();
      await checkout();
      event = 'start';
      detail = 'Staging denied (403). Checkout accepted (200).';
    } else if (path === '/api/action') {
      event = action;
      if (flow === 'atx' && ['staging', 'production'].includes(action)) {
        await deploy(action);
      } else if (flow === 'xjwt' && action === 'check') {
        await checkout();
      } else {
        const allowed = flow === 'atx' ? ['request', 'approve', 'reject'] : ['rotate', 'exchange'];
        if (!allowed.includes(action)) return json({ error: 'Invalid action for this scenario.' }, 400);
        try {
          detail = apply(state, action, actor, time, requestId);
        } catch (e) {
          return json({ error: e.message }, 409);
        }
        if (flow === 'xjwt') await checkout();
      }
      const trace = state.traces[flow];
      if (flow === 'xjwt') {
        const prefix = action === 'check' ? '' : detail.split('.')[0] + '. ';
        detail = prefix + trace.status + ' · ' + summary(flow, trace, phase);
      } else if (!detail) {
        detail = trace.status + ' · ' + summary(flow, trace, phase);
      }
    } else {
      if (typeof message !== 'string' || !message.trim() || message.length > 500)
        return json({ error: 'Enter 1–500 characters.' }, 400);
      if ((state.pauseUntil || 0) > time)
        return json({ error: 'Wait a few seconds before asking again.' }, 429);
      if (this.env.AI) {
        // Reserve before inference, including concurrent requests and case resets.
        const budget = this.kv.get('budget') || { next: 0, calls: 0 };
        if (budget.next > time || budget.calls >= 20)
          return json({ error: 'Chat limit reached. Wait or continue with the policy controls.' }, 429);
        this.kv.put('budget', { next: time + 3, calls: budget.calls + 1 });
      }
      question = message.trim();
      const tool = probe(flow, question);
      event = tool || 'chat';
      if (tool === 'check') await checkout();
      else if (tool) await deploy(tool);
      const trace = state.traces[flow];
      const evidence = {
        flow,
        actor,
        phase,
        grant: state.grant,
        lastCheck: trace,
        time,
        lastAction: state.history.filter((h) => h.flow === flow && !h.question).at(-1)?.event,
        recent: state.history
          .filter((h) => h.flow === flow)
          .slice(-4)
          .map((h) => h.question || h.detail),
      };
      evidence.checks = state.checks?.[flow] || [];
      let result;
      if (this.env.ANALYST && (this.env.AI || this.env.PI_FIXTURE === 'yes')) {
        try {
          const stub = this.env.ANALYST.get(this.env.ANALYST.idFromName(crypto.randomUUID()));
          result = await stub.analyze(question, evidence);
          agentTools = result?.tools || [];
        } catch (err) {
          console.warn(
            'Pi investigation failed:',
            err.name,
            this.env.PI_FIXTURE ? err.message : 'falling back',
          );
        }
      }
      const answer = result?.text || (await explain(this.env.AI, question, evidence));
      detail = answer || summary(flow, trace, phase);
      if (!answer && /production|replay|boundary|compare|both/i.test(question))
        detail = trace.boundary.map((b) => b.target + ' ' + b.status).join(' · ') + '. ' + detail;
      if (tool) detail = trace.status + ' · ' + detail;
      state.mode = result
        ? this.env.AI
          ? 'Pi · Workers AI'
          : 'Pi · Fixture'
        : answer
          ? 'Workers AI'
          : 'Rules';
      state.pauseUntil = this.env.AI ? time + 3 : 0;
    }

    // Recheck after signing/inference: two reviewers may have read the same pending version.
    if (
      (this.kv.get('case')?.revision || 0) !== version ||
      status(state, now()) !== status(state, time)
    ) {
      return json({ error: 'Case changed while processing. Refresh and try again.' }, 409);
    }
    state.revision = version + 1;
    if (reset) state.checks = {};
    state.checks ||= {};
    for (const key of checked) {
      const { status, reason, time, environment, boundary } = state.traces[key];
      state.checks[key] = [
        ...(state.checks[key] || []),
        { status, reason, time, environment, boundary },
      ].slice(-2);
    }
    state.history.push({
      time,
      actor,
      flow,
      question,
      detail,
      event,
      agentTools,
      mode: question ? state.mode : 'Policy',
    });
    state.history = state.history.slice(-60);
    this.ctx.storage.transactionSync(() => {
      if (reset) this.sql.exec('DELETE FROM events');
      this.sql.exec(
        'INSERT INTO events(ts,actor,flow,action,detail) VALUES(?,?,?,?,?)',
        time,
        actor,
        flow,
        event,
        question
          ? agentTools.length
            ? 'Pi read: ' + agentTools.join(', ')
            : event === 'chat'
              ? 'Read-only explanation'
              : 'API check: ' + state.traces[flow].status
          : detail,
      );
      this.sql.exec('DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - 100');
      this.kv.put('case', state);
    });
    this.token = nextToken;
    await this.ctx.storage.setAlarm(Date.now() + 86400000);
    return json(view());
  }
}
