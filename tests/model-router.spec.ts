import { test, expect } from '@playwright/test';
import { recommend, budgetError, fits, type Inventory, type Options } from '../src/modelRouter';
import { readinessKey, type DirectorConfig } from '../src/directorRuntime';

const api: DirectorConfig = { provider: 'gemini', model: 'gemini-studio', maxTokens: 4096, endpoint: '' };
const inventory: Inventory = {
  availableMib: 8192,
  error: null,
  models: [
    { name: 'too-large:8b', bytes: 7_500_000_000 },
    { name: 'qwen3:1.7b', bytes: 1_400_000_000 },
  ],
};
const base: Options = {
  primary: api,
  saved: {},
  task: 'crew',
  limits: { calls: 1, tokens: 2048 },
  frames: false,
  inventory,
  readiness: {
    [readinessKey(api)]: {
      credentialSource: 'session',
      credential: { state: 'ready', message: '' },
      configuration: { state: 'ready', message: '' },
      availability: { state: 'unknown', message: '' },
      acceptsFrames: true,
    },
  },
};

test('router allocates one API call to picture and fits local support into available memory', () => {
  const p = recommend({ ...base, frames: true });
  expect(p.rows.map((r) => r.config.model)).toEqual(['gemini-studio', 'qwen3:1.7b', 'qwen3:1.7b']);
  expect(p.rows[0].config.maxTokens).toBe(2048);
  expect(api.maxTokens).toBe(4096);
  expect(budgetError(p.rows, base.limits)).toBe('');
  expect(budgetError(p.rows, { calls: 0, tokens: 2048 })).toMatch(/local only/i);
  expect(budgetError(p.rows, { calls: 1, tokens: 1024 })).toMatch(/token/i);
  expect(recommend({ ...base, frames: true, limits: { calls: 0, tokens: 2048 } }).rows).toHaveLength(0);
  expect(recommend({ ...base, task: 'titles', frames: true }).rows[0].config.provider).toBe('ollama');
});

test('unknown setup, cloud aliases, resource pressure and invalid caps never produce a fake match', () => {
  expect(recommend({ ...base, inventory: null, readiness: {} }).rows).toEqual([]);
  for (const x of [
    { ...inventory, availableMib: null },
    { ...inventory, availableMib: 2900 },
    { ...inventory, models: [{ name: 'example:cloud', bytes: 3000 }] },
    { ...inventory, error: 'unavailable' },
  ]) {
    expect(fits(x, x.models[0])).toBe(false);
    expect(recommend({ ...base, inventory: x }).rows).toEqual([]);
  }
  const all = recommend({ ...base, limits: { calls: 3, tokens: 3073 }, inventory: null });
  expect(all.rows.map((r) => r.config.maxTokens)).toEqual([1024, 1024, 1024]);
  expect(budgetError(all.rows, { calls: 2, tokens: 4096 })).toMatch(/call/i);
  expect(budgetError(all.rows, { calls: NaN, tokens: 4096 })).toBeTruthy();
  expect(recommend({ ...base, task: 'director', readiness: {}, inventory: null }).rows).toHaveLength(0);
  expect(recommend({ ...base, task: 'director', readiness: {}, inventory }).rows[0].config.provider).toBe(
    'ollama',
  );
});

test('sub-billion models serve titles while the router keeps them out of edit passes', () => {
  const tiny = { name: 'writer:latest', bytes: 522_653_767, parameterSize: '751.63M' };
  const setup = {
    ...base,
    limits: { calls: 0, tokens: 2048 },
    inventory: { ...inventory, models: [tiny, ...inventory.models] },
  };
  expect(recommend({ ...setup, task: 'titles' }).rows[0].config.model).toBe(tiny.name);
  expect(recommend(setup).rows.map((row) => row.config.model)).toEqual(Array(3).fill('qwen3:1.7b'));
  for (const model of [tiny, { name: 'qwen3:0.6b', bytes: tiny.bytes }]) {
    const only = { ...setup, inventory: { ...inventory, models: [model] } };
    expect(recommend(only).rows).toHaveLength(0);
    expect(recommend(only).reason).toMatch(/titles/i);
  }
});
