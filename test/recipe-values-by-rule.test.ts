/**
 * The recipe's token counts, model names and ratios, by the rule their names
 * state: a `*Tokens` field refuses a negative and a fraction, a `model` or
 * `*Model` field refuses a blank string, a `*Ratio` field refuses a negative —
 * except the fields the host gives a meaning past the rule, listed here with
 * the value they take and why. The walk finds the fields by name, so a new one
 * declared with a bare `number()` or `text()` fails here, with its path
 * (#653, #656, #724). The walk reads unions, intersections, both ends of a
 * pipe, arrays, tuples and a tuple's rest, records, maps, sets and lazy
 * schemas, however nested, and fails loudly on a container kind it doesn't
 * read.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { recipeShape, validateRecipe } from '../src/recipe-schema.js';

type Found = { path: string; field: z.ZodType };

/** The schema under optional / nullable / default / readonly / catch wrappers and a lazy thunk. */
function unwrap(field: z.ZodType): z.ZodType {
  let f: z.ZodType = field;
  for (let i = 0; i <= 16; i++) {
    if (f instanceof z.ZodOptional || f instanceof z.ZodNullable || f instanceof z.ZodDefault || f instanceof z.ZodPrefault
      || f instanceof z.ZodReadonly || f instanceof z.ZodNonOptional || f instanceof z.ZodCatch) f = f.unwrap() as z.ZodType;
    else if (f instanceof z.ZodLazy) f = f.unwrap() as z.ZodType;
    else return f;
  }
  throw new Error(`more than 16 wrappers around a field of the recipe schema (${field.constructor.name})`);
}

/** Every schema an object's field can be: the field itself, each branch of a union / intersection, both ends of a pipe. */
function branches(field: z.ZodType): z.ZodType[] {
  const f = unwrap(field);
  if (f instanceof z.ZodUnion || f instanceof z.ZodDiscriminatedUnion) return (f.options as z.ZodType[]).flatMap(branches);
  if (f instanceof z.ZodIntersection) return [...branches(f.def.left as z.ZodType), ...branches(f.def.right as z.ZodType)];
  if (f instanceof z.ZodPipe) return [...branches(f.in as z.ZodType), ...branches(f.out as z.ZodType)];
  return [f];
}

/** The objects under a schema, through arrays, tuples, records and maps however nested, each with the path that reaches it. */
function objectsUnder(field: z.ZodType, path: string, depth: number): Array<[z.ZodObject, string]> {
  if (depth > 12) throw new Error(`the recipe schema nests deeper than 12 at ${path}`);
  const out: Array<[z.ZodObject, string]> = [];
  for (const b of branches(field)) {
    if (b instanceof z.ZodObject) out.push([b, path]);
    else if (b instanceof z.ZodArray) out.push(...objectsUnder(b.element as z.ZodType, `${path}[]`, depth + 1));
    else if (b instanceof z.ZodTuple) {
      (b.def.items as z.ZodType[]).forEach((item, i) => out.push(...objectsUnder(item, `${path}[${i}]`, depth + 1)));
      if (b.def.rest) out.push(...objectsUnder(b.def.rest as z.ZodType, `${path}[]`, depth + 1));
    }
    else if (b instanceof z.ZodRecord || b instanceof z.ZodMap) out.push(...objectsUnder(b.valueType as z.ZodType, `${path}.*`, depth + 1));
    else if (b instanceof z.ZodSet) out.push(...objectsUnder(b.def.valueType as z.ZodType, `${path}[]`, depth + 1));
    else {
      // A kind that holds schemas this walk doesn't read would hide fields: said loudly, so the guard keeps its promise as the schema grows.
      const def = (b as { def: Record<string, unknown> }).def;
      for (const key of ['innerType', 'shape', 'element', 'valueType', 'items', 'options', 'left', 'right', 'in', 'out', 'input', 'output']) {
        if (key in def) throw new Error(`the walk doesn't read a ${b.constructor.name} (its def has ${key}) at ${path || 'the root'}`);
      }
    }
  }
  return out;
}

/** Every field under `shape`, by its dotted path; a schema reached by two paths is walked under each (depth-bounded). */
function walk(shape: Record<string, z.ZodType>, at: string, out: Found[], depth: number): void {
  if (depth > 12) throw new Error(`the recipe schema nests deeper than 12 at ${at}`);
  for (const [key, field] of Object.entries(shape)) {
    const path = at ? `${at}.${key}` : key;
    out.push({ path, field });
    for (const [o, p] of objectsUnder(field, path, depth)) walk(o.shape as Record<string, z.ZodType>, p, out, depth + 1);
  }
}

const fields: Found[] = [];
walk(recipeShape as unknown as Record<string, z.ZodType>, '', fields, 0);
const refuses = (field: z.ZodType, value: unknown) => !field.safeParse(value).success;
const last = (path: string) => path.split('.').pop()!.replace(/\[.*$/, '');
const tokens = fields.filter((f) => /Tokens$/.test(last(f.path)));
const models = fields.filter((f) => /^model$|Model$/.test(last(f.path)));
const ratios = fields.filter((f) => /Ratio$/.test(last(f.path)));

/** The fields the host gives a meaning past the rule their name states: the value each takes, and the
 *  test or doc that states it. A listed field must exist and must still take its value, so tightening
 *  one later means removing its entry here. */
const BY_DESIGN: Record<string, { takes: unknown[]; because: string }> = {
  'agent.maxTokens': { takes: [0], because: 'recipe-fit: "agent.maxTokens as 0: loads and runs as before"; a fraction, a negative, or one past the safe range is refused here, since it reached the provider as max_tokens' },
  'agent.contextBudgetTokens': { takes: [-1, 1.5, 1e16], because: 'number(): recipe-fit "a budget no larger than maxTokens, 0 and below included, is refused", by the fit, naming the head and tail; a fraction or a huge value is compared as it is, and the fit refuses what does not fit' },
  'agent.strategy.headWindowTokens': { takes: [-1, 1.5, 1e16], because: 'number(): recipe-fit "a head of zero or less is no head"; the fit sizes the rest' },
  'agent.strategy.recentWindowTokens': { takes: [-1, 1.5, 1e16], because: 'number(): recipe-fit "an own tail of zero or less is no tail"; the fit sizes the rest' },
  'agent.strategy.overBudgetGraceRatio': { takes: [-1], because: 'recipe-fit: "with a negative grace, history past the windows leaves the head and tail at their sizes"' },
  'agent.thinking.budgetTokens': { takes: [1.5, 1e16], because: "aboveZero is the field's own rule ('a positive number (finite)'); no test states a fraction's meaning, and the provider's ceiling is the provider's to refuse" },
  'agent.maxStreamTokens': { takes: [1.5, 1e16], because: "aboveZero is the field's own rule; compared with counts, a fraction or a huge value is harmless" },
  'agent.strategy.kvUnified.thinkingHalfLifeTokens': { takes: [1.5, 1e16], because: 'a decay scale (half-life), not a count' },
  'agent.strategy.kvUnified.policy.continuityRecencyHalfLifeTokens': { takes: [1.5, 1e16], because: 'a decay scale (half-life), not a count' },
  'modules.wake.judge.maxInputTokens': { takes: [1e16], because: "the judge's own rule is 4000 or more; a cap compared with counts, so a value past the safe range caps nothing and harms nothing" },
  'agent.model': { takes: [''], because: '"" means the host\'s default model, or MODEL from the environment (recipe-fit: "a refusal names MODEL only where MODEL changes the model the recipe runs")' },
  'modules.subagents.defaultModel': { takes: [''], because: '"" means the agent\'s resolved model (src/index.ts, the subagent module\'s config)' },
};
/** The probe values a field is held to, less the ones it is listed as taking: a listed field is exempt from a value, not from the rule. */
const probes = (f: Found, values: unknown[]) => values.filter((v) => !(BY_DESIGN[f.path]?.takes ?? []).includes(v));
const loose = (list: Found[], values: unknown[]) => list.filter((f) => probes(f, values).some((v) => !refuses(f.field, v))).map((f) => f.path);

describe('recipe values by the rule their names state', () => {
  test('the walk reaches the fields it is for, and more than the issues named', () => {
    const paths = fields.map((f) => f.path);
    for (const p of ['agent.maxTokens', 'agent.strategy.headWindowTokens', 'agent.strategy.compressionModel', 'agent.strategy.overBudgetGraceRatio',
      'agent.strategy.kvUnified.policy.budgetLowRatio', 'modules.subagents.defaultMaxTokens', 'modules.retrieval.model']) expect(paths).toContain(p);
    expect(tokens.length + models.length + ratios.length).toBeGreaterThan(30);
  });

  test('every *Tokens field refuses a negative, a fraction and an integer past the safe range, but the value a listed field takes', () => {
    expect(loose(tokens, [-1, 1.5, 1e16])).toEqual([]);
  });

  test('every model / *Model field refuses a blank string, agent.model and defaultModel included', () => {
    expect(loose(models, ['   ', '\t', '\u00a0'])).toEqual([]);
  });

  test('every *Ratio field refuses a negative, but the value a listed field takes', () => {
    expect(loose(ratios, [-1])).toEqual([]);
  });

  test('each field listed by design exists and still takes the value it is listed for', () => {
    const all = new Map(fields.map((f) => [f.path, f.field]));
    const stale = Object.keys(BY_DESIGN).filter((path) => !all.has(path));
    expect(stale).toEqual([]);
    const tightened = Object.entries(BY_DESIGN).filter(([path, { takes }]) => takes.some((v) => refuses(all.get(path)!, v))).map(([path]) => path);
    expect(tightened).toEqual([]);
  });

  test('the counts keep 0: a strategy count of zero loads, as it did', () => {
    const r: any = base();
    for (const k of ['compressionMaxTokens', 'l1BudgetTokens', 'maxMessageTokens', 'kvStableReachTokens', 'productionBudgetTokens', 'toolUseInputMaxTokens']) r.agent.strategy[k] = 0;
    r.agent.contextBudgetTokens = null;
    expect(() => validateRecipe(r)).not.toThrow();
  });

  test('the values the issues named are refused at load, each naming its own path', () => {
    const cases: Array<[string[], unknown, string]> = [
      [['agent', 'strategy', 'compressionModel'], '   ', 'Recipe agent.strategy.compressionModel must be a non-empty string with a character that isn\'t whitespace'],
      [['agent', 'model'], '   ', 'Recipe agent.model must be "" or a string with a character that isn\'t whitespace'],
      [['modules', 'subagents', 'defaultModel'], '\t', 'Recipe modules.subagents.defaultModel must be "" or a string with a character that isn\'t whitespace'],
      [['agent', 'strategy', 'targetChunkTokens'], 0, 'Recipe agent.strategy.targetChunkTokens must be a positive safe integer'],
      [['agent', 'strategy', 'summaryTargetTokens'], 0, 'Recipe agent.strategy.summaryTargetTokens must be a positive safe integer'],
      [['agent', 'maxTokens'], -1, 'Recipe agent.maxTokens must be a whole number from 0 to Number.MAX_SAFE_INTEGER'],
      [['agent', 'strategy', 'maxMessageTokens'], -1, 'Recipe agent.strategy.maxMessageTokens must be a non-negative safe integer'],
      [['agent', 'strategy', 'compressionSlackRatio'], 1, 'Recipe agent.strategy.compressionSlackRatio must be a number from 0 up to, not including, 1'],
      [['agent', 'strategy', 'kvUnified', 'policy', 'budgetHighRatio'], 1.5, 'budgetHighRatio must be a number from 0 to 1'],
      [['agent', 'strategy', 'compressionModel'], '', 'Recipe agent.strategy.compressionModel must be a non-empty string'],
      [['agent', 'strategy', 'compressionFallbackModel'], '   ', 'Recipe agent.strategy.compressionFallbackModel must be a non-empty string'],
      [['agent', 'strategy', 'compressionMaxTokens'], -1, 'Recipe agent.strategy.compressionMaxTokens must be a non-negative safe integer'],
      [['agent', 'strategy', 'l1BudgetTokens'], 1.5, 'Recipe agent.strategy.l1BudgetTokens must be a non-negative safe integer'],
      [['agent', 'strategy', 'kvStableReachTokens'], -1, 'Recipe agent.strategy.kvStableReachTokens must be a non-negative safe integer'],
      [['agent', 'strategy', 'compressionSlackRatio'], -1, 'Recipe agent.strategy.compressionSlackRatio must be a number from 0 up to, not including, 1'],
      [['modules', 'subagents', 'defaultMaxTokens'], -1, 'Recipe modules.subagents.defaultMaxTokens must be a non-negative safe integer'],
    ];
    for (const [path, value, said] of cases) {
      const r: any = base();
      let at = r; for (const k of path.slice(0, -1)) at = at[k] ??= {};
      at[path[path.length - 1]] = value;
      expect(() => validateRecipe(r)).toThrow(said);
    }
  });
});

function base() {
  return { name: 'probe', agent: { name: 'Mira', systemPrompt: 'sys', strategy: { type: 'autobiographical' } } };
}
