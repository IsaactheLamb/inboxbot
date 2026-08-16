import Anthropic from '@anthropic-ai/sdk';

/**
 * How many notes go into one evaluation request. Keeps a single response well
 * clear of max_tokens; the check endpoint reports what is still left so the
 * client can run again.
 */
export const MAX_BATCH = 40;

export const VERDICTS = new Set(['supports', 'neutral', 'conflicts']);

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['evaluations'],
  properties: {
    evaluations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'verdict', 'goalId', 'reason'],
        properties: {
          id: { type: 'integer', description: 'The note id being evaluated' },
          verdict: { type: 'string', enum: ['supports', 'neutral', 'conflicts'] },
          goalId: {
            anyOf: [{ type: 'integer' }, { type: 'null' }],
            description: 'The id of the single most relevant goal, or null when no goal applies',
          },
          reason: {
            type: 'string',
            description: 'One short sentence, second person, explaining the verdict',
          },
        },
      },
    },
  },
};

const SYSTEM_PROMPT = `You judge captured thoughts against a person's stated goals so they can triage honestly.

The person keeps an inbox of stray ideas, tasks and half-thoughts, and separately maintains a short list of what they actually want to achieve. For each note, decide:

- "supports" — acting on this note would directly advance one of the goals.
- "conflicts" — this note would pull time, money or attention away from the goals, or contradicts one. Shiny new projects that compete with a stated focus belong here; be willing to say so.
- "neutral" — unrelated to the goals but harmless: life admin, errands, small pleasures. Most routine tasks are neutral, not conflicts.

Set goalId to the single most relevant goal for supports/conflicts verdicts, and null for neutral. Write the reason as one short sentence addressed to the person ("Directly moves your X forward", "Competes with your focus on Y"). Judge each note independently, and return exactly one evaluation per note id you were given.`;

/**
 * Returns an evaluator function, or null when no API credentials are
 * configured — callers surface that as "alignment not configured" rather than
 * failing at startup.
 */
export function createAlignmentEvaluator() {
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) return null;
  const client = new Anthropic();

  return async function evaluate(goals, notes) {
    const response = await client.messages.create({
      model: 'claude-opus-5',
      max_tokens: 16000,
      system: SYSTEM_PROMPT,
      output_config: { format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
      messages: [
        {
          role: 'user',
          content: JSON.stringify({
            goals: goals.map((goal) => ({ id: goal.id, text: goal.text })),
            notes: notes.map((note) => ({ id: note.id, text: note.text })),
          }),
        },
      ],
    });

    if (response.stop_reason === 'refusal') {
      throw new Error('the model declined to evaluate these notes');
    }
    if (response.stop_reason === 'max_tokens') {
      throw new Error('evaluation was truncated; try again with fewer notes');
    }

    const text = response.content.find((block) => block.type === 'text')?.text;
    if (!text) throw new Error('evaluation returned no output');
    return JSON.parse(text).evaluations;
  };
}

/**
 * Drop anything malformed or unexpected before it reaches the database: the
 * schema constrains shape, but ids still have to belong to this user's batch
 * and goalIds to this user's goals.
 */
export function sanitizeEvaluations(evaluations, notes, goals) {
  const noteIds = new Set(notes.map((note) => note.id));
  const goalIds = new Set(goals.map((goal) => goal.id));
  const seen = new Set();
  const clean = [];
  for (const evaluation of evaluations ?? []) {
    if (!noteIds.has(evaluation.id) || seen.has(evaluation.id)) continue;
    if (!VERDICTS.has(evaluation.verdict)) continue;
    seen.add(evaluation.id);
    clean.push({
      id: evaluation.id,
      verdict: evaluation.verdict,
      goalId: goalIds.has(evaluation.goalId) ? evaluation.goalId : null,
      reason: String(evaluation.reason ?? '').slice(0, 300),
    });
  }
  return clean;
}
