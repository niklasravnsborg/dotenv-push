import type { EnvVars } from '../types/index.js';

/**
 * The slice of a Vercel environment a push writes to: one of the built-in
 * targets, or a custom environment by id.
 */
export type VercelScope =
  | { kind: 'target'; target: string }
  | { kind: 'custom'; id: string };

/** A variable as returned by the Vercel API with `decrypt=true`. */
export interface RemoteEnv {
  id: string;
  key: string;
  value?: string;
  type?: string;
  target: string[];
  customEnvironmentIds: string[];
  gitBranch?: string;
}

export type VercelEnvType = 'encrypted' | 'plain';

export interface VercelEnvPlan {
  /** Keys whose value and type already match. */
  unchanged: string[];
  /** New variables to create in the scope. */
  create: { key: string; value: string; type: VercelEnvType }[];
  /** Variables only in this scope, updated in place. */
  update: { id: string; key: string; value: string; type: VercelEnvType }[];
  /** Variables only in this scope that are no longer wanted. */
  remove: { id: string; key: string }[];
  /** Variables shared with other scopes; this scope is taken off them. */
  detach: {
    id: string;
    key: string;
    target: string[];
    customEnvironmentIds: string[];
  }[];
}

export function envTypeFor(key: string): VercelEnvType {
  return key.includes('KEY') || key.includes('SECRET') || key.includes('TOKEN')
    ? 'encrypted'
    : 'plain';
}

function inScope(env: RemoteEnv, scope: VercelScope) {
  return scope.kind === 'target'
    ? env.target.includes(scope.target)
    : env.customEnvironmentIds.includes(scope.id);
}

/**
 * Compare the local env vars with what Vercel has for one scope and return
 * the smallest set of API calls that makes the scope match the file.
 * Variables shared with other targets are never changed for those targets.
 */
export function planVercelEnvChanges(
  envVars: EnvVars,
  remote: RemoteEnv[],
  scope: VercelScope
): VercelEnvPlan {
  const plan: VercelEnvPlan = {
    unchanged: [],
    create: [],
    update: [],
    remove: [],
    detach: [],
  };
  const handled = new Set<string>();

  for (const env of remote.filter(env => inScope(env, scope))) {
    const value = Object.hasOwn(envVars, env.key)
      ? envVars[env.key]
      : undefined;
    const type = envTypeFor(env.key);
    const wanted =
      value !== undefined && !env.gitBranch && !handled.has(env.key);
    const shared = env.target.length + env.customEnvironmentIds.length > 1;

    if (wanted && env.value === value && env.type === type) {
      plan.unchanged.push(env.key);
      handled.add(env.key);
    } else if (wanted && !shared) {
      plan.update.push({ id: env.id, key: env.key, value, type });
      handled.add(env.key);
    } else if (shared) {
      plan.detach.push({
        id: env.id,
        key: env.key,
        target:
          scope.kind === 'target'
            ? env.target.filter(t => t !== scope.target)
            : env.target,
        customEnvironmentIds:
          scope.kind === 'custom'
            ? env.customEnvironmentIds.filter(id => id !== scope.id)
            : env.customEnvironmentIds,
      });
    } else {
      plan.remove.push({ id: env.id, key: env.key });
    }
  }

  for (const [key, value] of Object.entries(envVars)) {
    if (!handled.has(key)) {
      plan.create.push({ key, value, type: envTypeFor(key) });
    }
  }

  return plan;
}
