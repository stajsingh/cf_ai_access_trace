import { DurableObject } from 'cloudflare:workers';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle } from 'agents/lifecycle';
import { createAI } from 'agents/models/pi-ai';
import { system, plainAnswer } from './chat.js';

const model = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

// Each run sees a bounded snapshot, never the case storage handle or signing keys.
export class Investigator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const ai = createAI({ binding: env.AI || (env.PI_FIXTURE === 'yes' ? fixture : null) });
    const registry = createRegistry();
    const tool = (name, description, read) => ({
      name,
      description,
      parameters: obj({}),
      replay: 'safe',
      execute: async () => {
        const snapshot = ctx.storage.kv.get('snapshot');
        if (!snapshot) throw Error('Case snapshot unavailable');
        const evidence = read(snapshot);
        ctx.storage.kv.put('used:' + name, true);
        return { output: [{ type: 'text', text: JSON.stringify(evidence) }] };
      },
    });
    registry.install({
      name: 'iam-evidence',
      sections: [
        {
          key: 'preamble',
          tag: false,
          render: () =>
            system +
            ' Always call inspect_decision once immediately. It includes both boundary results. Answer from this evidence in plain English. Only call inspect_review for review questions or compare_checks for prior results. Do not print JSON, function names, tool requests or code. Include the observed HTTP status, the exact failing requirement and the next step.',
        },
      ],
      tools: [
        tool(
          'inspect_decision',
          'Read the last API response, verified claims and enforcement steps.',
          (s) => ({
            ...s.lastCheck,
            currentPhase: s.phase,
            selectedFlow: s.flow,
            policy:
              s.flow === 'atx'
                ? 'The workflow has a verified identity. deploy:write is required. Only staging is eligible. Production is always outside scope.'
                : 'Checkout requires a proof signed with the token-bound key. A second use of a proof is always denied.',
          }),
        ),
        tool('inspect_review', 'Read current review, environment, reviewer and expiry.', (s) => ({
          phase: s.phase,
          grant: s.grant,
          time: s.time,
        })),
        tool(
          'verify_boundary',
          'Return both results of the last scope or replay test for this credential.',
          (s) => s.lastCheck.boundary,
        ),
        tool(
          'compare_checks',
          'Compare the last two API decisions for the selected scenario.',
          (s) => s.checks,
        ),
      ],
    });
    this.pi = new PiHarness({
      harness: ({ storage, context, instrument }) => {
        const models = createModels();
        models.setProvider(ai.provider);
        return Harness.open(
          storage,
          instrument({ models, registry, settings: { retry: { maxRetries: 0 } } }),
          context,
        );
      },
      defaults: { model: ai(model), maxTurns: 3 },
    });
    this.lifecycle = Lifecycle.install(this).use(this.pi);
  }

  async analyze(question, evidence) {
    this.ctx.storage.kv.put('snapshot', evidence);
    try {
      const { text } = await this.pi.prompt(
        JSON.stringify({ question, flow: evidence.flow, actor: evidence.actor, recent: evidence.recent }),
      );
      const tools = ['inspect_decision', 'inspect_review', 'compare_checks', 'verify_boundary'].filter(
        (name) => this.ctx.storage.kv.get('used:' + name),
      );
      const answer = plainAnswer(text);
      if (!tools.includes('inspect_decision') || !answer) return null;
      return { text: answer, tools };
    } finally {
      await this.pi.dispose();
      await this.ctx.storage.deleteAll();
    }
  }
}

// Offline fixture simulates a model's tool call and final response for the integration suite.
const fixture = {
  async run(_model, input) {
    const result = input.messages.find((m) => m.role === 'tool');
    const delta = result
      ? { role: 'assistant', content: 'Fixture: read-only evidence inspected.' }
      : {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_trace',
              type: 'function',
              function: { name: 'inspect_decision', arguments: '{}' },
            },
          ],
        };
    const chunk = {
      id: 'fixture',
      object: 'chat.completion.chunk',
      model,
      created: 1,
      choices: [{ index: 0, delta, finish_reason: null }],
    };
    const end = {
      ...chunk,
      choices: [{ index: 0, delta: {}, finish_reason: result ? 'stop' : 'tool_calls' }],
    };
    return new Response(
      [chunk, end, '[DONE]']
        .map((c) => 'data: ' + (typeof c === 'string' ? c : JSON.stringify(c)) + '\n\n')
        .join(''),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  },
};
