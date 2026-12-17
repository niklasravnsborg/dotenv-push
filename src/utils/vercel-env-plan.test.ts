import { describe, expect, it } from 'bun:test';
import { planVercelEnvChanges, type RemoteEnv } from './vercel-env-plan.js';

const production = { kind: 'target', target: 'production' } as const;

function remote(env: Partial<RemoteEnv> & { key: string }): RemoteEnv {
  return {
    id: `id-${env.key}`,
    type: 'plain',
    target: ['production'],
    customEnvironmentIds: [],
    ...env,
  };
}

describe('planVercelEnvChanges', () => {
  it('leaves matching variables alone and only touches the rest', () => {
    const plan = planVercelEnvChanges(
      { SAME: 'a', CHANGED: 'new', ADDED: 'x' },
      [
        remote({ key: 'SAME', value: 'a' }),
        remote({ key: 'CHANGED', value: 'old' }),
        remote({ key: 'GONE', value: 'y' }),
      ],
      production
    );

    expect(plan).toEqual({
      unchanged: ['SAME'],
      create: [{ key: 'ADDED', value: 'x', type: 'plain' }],
      update: [
        { id: 'id-CHANGED', key: 'CHANGED', value: 'new', type: 'plain' },
      ],
      remove: [{ id: 'id-GONE', key: 'GONE' }],
      detach: [],
    });
  });

  it('updates a variable whose type no longer matches', () => {
    const plan = planVercelEnvChanges(
      { API_KEY: 'k' },
      [remote({ key: 'API_KEY', value: 'k', type: 'sensitive' })],
      production
    );

    expect(plan.update).toEqual([
      { id: 'id-API_KEY', key: 'API_KEY', value: 'k', type: 'encrypted' },
    ]);
  });

  it('ignores variables of other targets', () => {
    const plan = planVercelEnvChanges(
      { FOO: 'a' },
      [remote({ key: 'BAR', value: 'b', target: ['preview'] })],
      production
    );

    expect(plan.remove).toEqual([]);
    expect(plan.create).toEqual([{ key: 'FOO', value: 'a', type: 'plain' }]);
  });

  it('keeps shared variables for their other targets', () => {
    const plan = planVercelEnvChanges(
      { CHANGED: 'new' },
      [
        remote({
          key: 'CHANGED',
          value: 'old',
          target: ['production', 'preview'],
        }),
        remote({
          key: 'GONE',
          value: 'y',
          target: ['production', 'preview'],
        }),
      ],
      production
    );

    expect(plan.detach).toEqual([
      {
        id: 'id-CHANGED',
        key: 'CHANGED',
        target: ['preview'],
        customEnvironmentIds: [],
      },
      {
        id: 'id-GONE',
        key: 'GONE',
        target: ['preview'],
        customEnvironmentIds: [],
      },
    ]);
    expect(plan.create).toEqual([
      { key: 'CHANGED', value: 'new', type: 'plain' },
    ]);
  });

  it('keeps a shared variable that already matches', () => {
    const plan = planVercelEnvChanges(
      { SAME: 'a' },
      [remote({ key: 'SAME', value: 'a', target: ['production', 'preview'] })],
      production
    );

    expect(plan.unchanged).toEqual(['SAME']);
    expect(plan.detach).toEqual([]);
  });

  it('removes branch overrides, since the file has no branches', () => {
    const plan = planVercelEnvChanges(
      { FOO: 'a' },
      [
        remote({ key: 'FOO', value: 'a', target: ['preview'] }),
        remote({
          id: 'branch',
          key: 'FOO',
          value: 'b',
          target: ['preview'],
          gitBranch: 'feature',
        }),
      ],
      { kind: 'target', target: 'preview' }
    );

    expect(plan.unchanged).toEqual(['FOO']);
    expect(plan.remove).toEqual([{ id: 'branch', key: 'FOO' }]);
  });

  it('scopes custom environments by id', () => {
    const plan = planVercelEnvChanges(
      {},
      [
        remote({
          key: 'GONE',
          value: 'y',
          target: [],
          customEnvironmentIds: ['env_staging', 'env_qa'],
        }),
      ],
      { kind: 'custom', id: 'env_staging' }
    );

    expect(plan.detach).toEqual([
      {
        id: 'id-GONE',
        key: 'GONE',
        target: [],
        customEnvironmentIds: ['env_qa'],
      },
    ]);
  });
});
