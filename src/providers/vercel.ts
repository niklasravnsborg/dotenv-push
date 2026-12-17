import { Vercel } from '@vercel/sdk';
import {
  CreateProjectEnv11,
  CreateProjectEnv12,
  OneTarget,
} from '@vercel/sdk/models/createprojectenvop.js';
import type { EditProjectEnvTarget } from '@vercel/sdk/models/editprojectenvop.js';
import { VercelError } from '@vercel/sdk/models/vercelerror.js';
import {
  ConfigError,
  VercelApiError,
  type VercelPushOptions,
} from '../types/index.js';
import { prompt } from '../utils/input.js';
import { getProjectIdFromFile, getVercelToken } from '../utils/vercel.js';
import {
  planVercelEnvChanges,
  type VercelScope,
} from '../utils/vercel-env-plan.js';

const KNOWN_VERCEL_TARGETS = ['production', 'preview', 'development'] as const;

/**
 * Deploy environment variables to a Vercel environment
 * @param options Configuration for the deployment
 * @throws {ConfigError} When configuration is invalid
 * @throws {VercelApiError} When Vercel API calls fail
 */
export async function pushToVercel(options: VercelPushOptions): Promise<void> {
  // Get project ID from command line or from .vercel/project.json
  let projectId = options.projectId;

  if (!projectId) {
    try {
      projectId = getProjectIdFromFile();
      console.log(`Using project ID from .vercel/project.json: ${projectId}`);
    } catch (error) {
      throw new ConfigError(
        'Project ID is required. Use --project/-p flag or ensure .vercel/project.json exists.',
        error instanceof Error ? error : undefined
      );
    }
  }

  // Get Vercel token (from args, env, or prompt)
  const token = await getVercelToken(options.token);
  if (!token) {
    throw new ConfigError('Vercel token is required.');
  }

  // Initialize Vercel client
  const vercel = new Vercel({ bearerToken: token });

  try {
    // Use environment variables passed in options
    const envVars = options.envVars;
    const environmentTarget = options.target;
    const normalizedTarget = environmentTarget.toLowerCase();
    const isKnownTarget = KNOWN_VERCEL_TARGETS.includes(
      normalizedTarget as (typeof KNOWN_VERCEL_TARGETS)[number]
    );
    if (Object.keys(envVars).length === 0) {
      throw new ConfigError('No environment variables provided');
    }

    console.log(`Found ${Object.keys(envVars).length} environment variables`);
    console.log(`Target Vercel environment: ${environmentTarget}`);

    let customEnvironmentId: string | undefined;
    if (!isKnownTarget) {
      console.log(
        `Fetching custom environments for project ${projectId} matching target "${environmentTarget}"...`
      );
      const customEnvironments =
        await vercel.environment.getV9ProjectsIdOrNameCustomEnvironments({
          idOrName: projectId,
        });

      const match = (customEnvironments.environments || []).find(
        env => env.slug?.toLowerCase() === normalizedTarget
      );
      customEnvironmentId = match?.id;

      if (!customEnvironmentId) {
        throw new ConfigError(
          `Custom environment "${environmentTarget}" not found for project ${projectId}`
        );
      }

      console.log(
        `Using custom environment "${environmentTarget}" with id ${customEnvironmentId}`
      );
    }

    // Get current environment variables from Vercel
    console.log(
      `Fetching current ${environmentTarget} environment variables for project ${projectId}...`
    );
    const currentEnvs = await vercel.projects
      .filterProjectEnvs({ idOrName: projectId, decrypt: 'true' })
      .catch((error: unknown) => {
        // Error messages can quote the response body, which holds decrypted values.
        throw new VercelApiError(
          error instanceof VercelError
            ? `Failed to fetch environment variables: HTTP ${error.statusCode}`
            : 'Failed to fetch environment variables'
        );
      });

    // Without a full list, cleanup would silently skip stale variables.
    if (!('envs' in currentEnvs)) {
      throw new VercelApiError(
        'Unexpected response when fetching environment variables'
      );
    }

    const remote = currentEnvs.envs.flatMap(env =>
      env.id && env.key
        ? [
            {
              id: env.id,
              key: env.key,
              value: env.value,
              type: env.type,
              target: Array.isArray(env.target)
                ? env.target
                : env.target
                  ? [env.target]
                  : [],
              customEnvironmentIds: env.customEnvironmentIds ?? [],
              gitBranch: env.gitBranch,
            },
          ]
        : []
    );

    const scope: VercelScope = customEnvironmentId
      ? { kind: 'custom', id: customEnvironmentId }
      : { kind: 'target', target: normalizedTarget };
    const plan = planVercelEnvChanges(envVars, remote, scope);

    const changes = [
      ...plan.create.map(env => `+ ${env.key}`),
      ...plan.update.map(env => `~ ${env.key}`),
      ...[...plan.remove, ...plan.detach].map(env => `- ${env.key}`),
    ];

    console.log(
      `${plan.unchanged.length} unchanged, ${plan.create.length} to add, ${plan.update.length} to update, ${plan.remove.length + plan.detach.length} to remove`
    );

    if (changes.length === 0) {
      console.log(`Vercel ${environmentTarget} environment is up to date.`);
      return;
    }

    if (!options.skipConfirmation) {
      console.log(`\nChanges to the ${environmentTarget} environment:`);
      changes.forEach(line => {
        console.log(line);
      });

      const confirmation = await prompt('\nApply these changes? (yes/no): ');
      if (confirmation.toLowerCase() !== 'yes') {
        console.log('Operation cancelled.');
        return;
      }
    }

    for (const env of plan.remove) {
      await vercel.projects.removeProjectEnv({
        idOrName: projectId,
        id: env.id,
      });
      console.log(`Removed ${env.key}`);
    }

    // Shared variables keep their other targets; only this one is taken off.
    for (const env of plan.detach) {
      await vercel.projects.editProjectEnv({
        idOrName: projectId,
        id: env.id,
        requestBody:
          scope.kind === 'target'
            ? { target: env.target as EditProjectEnvTarget[] }
            : { customEnvironmentIds: env.customEnvironmentIds },
      });
      console.log(`Removed ${env.key} from ${environmentTarget}`);
    }

    for (const env of plan.update) {
      await vercel.projects.editProjectEnv({
        idOrName: projectId,
        id: env.id,
        requestBody: { value: env.value, type: env.type },
      });
      console.log(`Updated ${env.key}`);
    }

    if (plan.create.length > 0) {
      const { failed } = await vercel.projects.createProjectEnv({
        idOrName: projectId,
        requestBody: plan.create.map<CreateProjectEnv11 | CreateProjectEnv12>(
          ({ key, value, type }) =>
            scope.kind === 'target'
              ? {
                  key,
                  value,
                  type,
                  target: [scope.target] as unknown as OneTarget[],
                }
              : { key, value, type, customEnvironmentIds: [scope.id] }
        ),
      });
      if (failed.length > 0) {
        const reasons = failed.map(({ error }) =>
          [error.key ?? error.envVarKey, error.code].filter(Boolean).join(': ')
        );
        throw new VercelApiError(
          `Failed to add variables (${reasons.join(', ')})`
        );
      }
      plan.create.forEach(env => {
        console.log(`Added ${env.key}`);
      });
    }

    console.log(
      `Environment variables successfully deployed to Vercel ${environmentTarget} environment!`
    );
  } catch (error) {
    if (error instanceof ConfigError) {
      throw error;
    }

    const message = error instanceof Error ? error.message : String(error);
    throw new VercelApiError(
      `Failed to deploy to Vercel: ${message}`,
      error instanceof Error ? error : undefined
    );
  }
}
