import {
  getInput,
  setOutput,
  error,
  warning,
  setFailed,
  summary
} from '@actions/core'
import {DeploymentContext} from './context'
import deactivateEnvironment from './deactivate'
import getEnvByRef from './get-env'
import {checkEnvironmentNames} from './inputs'
import {isValidUrl} from './url'
import {withRetry} from './retry'
import {
  isValidDeploymentStatus,
  toApiDeploymentStatus,
  type CreateDeploymentResponse,
  type DeploymentData,
  type DeploymentStatus,
  type GitHubApiDeploymentStatus,
  type FinishStepArgs,
  type GetEnvStepArgs,
  type StartStepArgs,
  type EnvStepArgs
} from './types'

export enum Step {
  Start = 'start',
  Finish = 'finish',
  DeactivateEnv = 'deactivate-env',
  DeleteEnv = 'delete-env',
  GetEnv = 'get-env'
}

/**
 * Safely parse a JSON string that may be an array or a single value
 * @param input - The JSON string to parse
 * @returns The parsed value as an array, or the original string if parsing fails.
 *   `[]` is an empty list: it is what `get-env` outputs when it finds nothing.
 */
export function parseArrayOrString(input: string): string[] {
  try {
    const parsed = JSON.parse(input)
    if (Array.isArray(parsed)) {
      return parsed
    }
    // If it's not an array, return as single element
    return [input]
  } catch {
    // If parsing fails, treat as single string value
    return [input]
  }
}

/**
 * Convert an unknown value to DeploymentData with validation
 */
function toDeploymentData(dep: unknown): DeploymentData {
  if (typeof dep === 'string' || typeof dep === 'number') {
    return {id: String(dep), deployment_url: ''}
  }
  if (typeof dep === 'object' && dep !== null) {
    const obj = dep as Record<string, unknown>
    if (!('id' in obj)) {
      throw new Error(
        `Deployment object missing required 'id' field: ${JSON.stringify(dep)}. Expected format: {"id": "123"} or {"id": "123", "deployment_url": "https://..."}`
      )
    }
    return {
      id: String(obj.id),
      deployment_url:
        typeof obj.deployment_url === 'string' ? obj.deployment_url : '',
      ...(typeof obj.env_index === 'number' &&
        typeof obj.env_count === 'number' && {
          env_index: obj.env_index,
          env_count: obj.env_count
        }),
      ...(obj.deactivate_previous === true &&
        typeof obj.environment === 'string' && {
          deactivate_previous: obj.environment
        })
    }
  }
  throw new Error(
    `Invalid deployment data: ${JSON.stringify(dep)}. Expected a number, string, or object with an 'id' field.`
  )
}

/**
 * Safely parse deployment_id input
 * @param input - The deployment_id JSON string
 * @returns Array of deployment data objects
 */
export function parseDeploymentIds(input: string): DeploymentData[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch {
    throw new Error(
      `Failed to parse deployment_id as JSON: ${input}. Expected a number, JSON array, or JSON object.`
    )
  }

  // Handle single value (string or number)
  if (typeof parsed === 'string' || typeof parsed === 'number') {
    return [toDeploymentData(parsed)]
  }

  // Handle array of deployment objects
  if (Array.isArray(parsed)) {
    return parsed.map(toDeploymentData)
  }

  // Handle single deployment object
  if (typeof parsed === 'object' && parsed !== null) {
    return [toDeploymentData(parsed)]
  }

  throw new Error(
    `Invalid deployment_id format: ${input}. Expected a number, JSON array, or JSON object.`
  )
}

/**
 * Report results from Promise.allSettled.
 * @param throwOnFailure - When true (default), throws if any failed. When false, logs warnings instead.
 * @returns true if all succeeded, false if some failed
 */
function reportSettledResults(
  results: PromiseSettledResult<unknown>[],
  label: string,
  throwOnFailure = true
): boolean {
  const failures = results.filter(
    (r): r is PromiseRejectedResult => r.status === 'rejected'
  )
  const successes = results.filter(r => r.status === 'fulfilled')

  if (successes.length > 0) {
    console.log(`${label}: ${successes.length} succeeded`)
  }
  if (failures.length > 0) {
    const msg = `${label}: ${failures.length}/${results.length} failed`
    failures.forEach((f, i) => {
      error(`${label} failure ${i + 1}: ${f.reason}`)
    })
    if (throwOnFailure) {
      throw new Error(msg)
    }
    warning(msg)
    return false
  }
  return true
}

/**
 * Pair each deployment with its URL. When `start` could not create all the
 * deployments, env_url still lists every environment: use the position that
 * `start` recorded for each of them.
 */
function pairUrls(deployments: DeploymentData[], urls: string[]): string[] {
  if (deployments.length === urls.length) return urls

  const paired = deployments.map(dep =>
    dep.env_count === urls.length && dep.env_index !== undefined
      ? urls[dep.env_index]
      : undefined
  )
  if (!paired.every(url => url !== undefined)) {
    error('deployment_id and env_url must have the same length')
    throw new Error(
      `Length mismatch: deployment_id has ${deployments.length} items, env_url has ${urls.length} items`
    )
  }
  return paired
}

/**
 * The oldest deployment of this run in each environment: the ones before it are
 * the previous ones, and an environment listed twice keeps its two deployments.
 */
function oldestByEnvironment(
  deployments: {environment: string; id: number}[]
): [string, number][] {
  const oldest = new Map<string, number>()
  for (const {environment, id} of deployments) {
    oldest.set(environment, Math.min(id, oldest.get(environment) ?? id))
  }
  return [...oldest]
}

/** The environments whose operation succeeded, for the job summary. */
function succeeded(
  environments: string[],
  results: PromiseSettledResult<unknown>[]
): string {
  return (
    environments
      .filter((_, i) => results[i].status === 'fulfilled')
      .join(', ') || 'none'
  )
}

export async function run(
  step: Step,
  context: DeploymentContext
): Promise<void> {
  const {github} = context
  try {
    switch (step) {
      case Step.Start: {
        const args: StartStepArgs = {
          ...context.coreArgs,
          environment: getInput('env', {required: true}),
          gitRef: getInput('ref') || context.ref
        }

        if (args.isDebug) {
          console.log(`'${step}' arguments`, args)
        }

        const environments = checkEnvironmentNames(
          parseArrayOrString(args.environment)
        )

        if (args.isDebug) {
          console.log(`Environment(s) : ${environments}`)
        }

        if (environments.length === 0) {
          throw new Error('env is an empty list: there is nothing to deploy to')
        }

        if (
          args.autoInactive &&
          (args.transientEnvironment || args.productionEnvironment)
        ) {
          warning(
            'auto_inactive has no effect here: GitHub never deactivates the previous deployments of a transient or production environment. Leave auto_inactive out to have this action deactivate them, or set transient_environment to false.'
          )
        }

        if (args.dryRun) {
          console.log(
            `[dry-run] would create deployments for environments: ${environments.join(', ')}`
          )
          const mockOutput = environments.map((env, i) => ({
            id: `dry-run-${i}`,
            environment: env
          }))
          setOutput('deployment_id', JSON.stringify(mockOutput))
          setOutput('env', args.environment)
          await summary
            .addHeading('[Dry Run] Deployment Started', 3)
            .addTable([
              [
                {data: 'Environment', header: true},
                {data: 'ID', header: true}
              ],
              ...environments.map((env, i) => [env, `dry-run-${i}`])
            ])
            .write()
          break
        }

        // The previous production deployment serves until this one succeeds:
        // `finish` deactivates it then
        const deactivateOnFinish =
          !args.autoInactive && args.productionEnvironment

        // Create new deployments.
        // createDeployment is not idempotent, so it is intentionally not retried:
        // a timeout after a server-side success would create duplicate deployments.
        const deploymentResults = await Promise.allSettled(
          environments.map(env =>
            github.rest.repos.createDeployment({
              owner: context.owner,
              repo: context.repo,
              ref: args.gitRef,
              required_contexts: [],
              environment: env,
              auto_merge: false,
              description: args.desc,
              transient_environment: args.transientEnvironment,
              production_environment: args.productionEnvironment,
              payload: args.payload || ''
            })
          )
        )

        // Pair each created deployment with its environment by index so that
        // duplicate environment names cannot misalign the mapping
        const createdDeployments: {
          env: string
          position: {env_index: number; env_count: number}
          deployment: CreateDeploymentResponse
        }[] = []
        const failedEnvs: string[] = []

        deploymentResults.forEach((result, index) => {
          if (result.status === 'fulfilled') {
            createdDeployments.push({
              env: environments[index],
              position: {env_index: index, env_count: environments.length},
              deployment: result.value as CreateDeploymentResponse
            })
          } else {
            failedEnvs.push(environments[index])
            error(
              `Failed to create deployment for env ${environments[index]}: ${result.reason}`
            )
          }
        })

        if (failedEnvs.length > 0) {
          if (args.continueOnError && createdDeployments.length > 0) {
            warning(
              `Partial failure: could not create deployments for: ${failedEnvs.join(', ')}`
            )
          } else {
            // The ones that were created exist: without their ids, a finish
            // step could not close them and they would stay pending forever
            if (createdDeployments.length > 0) {
              setOutput(
                'deployment_id',
                JSON.stringify(
                  createdDeployments.map(({env, position, deployment}) => ({
                    ...deployment.data,
                    environment: env,
                    status: 'unknown',
                    ...position
                  }))
                )
              )
            }
            throw new Error(
              `Failed to create deployments for: ${failedEnvs.join(', ')}`
            )
          }
        }

        if (args.isDebug) {
          console.log('Deployments data')
          console.log(createdDeployments)
        }

        // Create deployment status for each deployment
        const statusResults = await Promise.allSettled(
          createdDeployments.map(({deployment}) =>
            withRetry(() =>
              github.rest.repos.createDeploymentStatus({
                owner: context.owner,
                repo: context.repo,
                deployment_id: deployment.data.id,
                state: 'in_progress',
                description: args.desc,
                log_url: args.logsURL
              })
            )
          )
        )

        const startedDeployments = createdDeployments.map(
          ({env, position, deployment}, index) => ({
            ...deployment.data,
            environment: env,
            status:
              statusResults[index].status === 'fulfilled'
                ? 'in_progress'
                : 'unknown',
            ...position,
            ...(deactivateOnFinish && {deactivate_previous: true})
          })
        )

        setOutput('deployment_id', JSON.stringify(startedDeployments))
        setOutput('env', args.environment)

        reportSettledResults(
          statusResults,
          'Create deployment statuses',
          !args.continueOnError
        )

        // Deactivate the previous deployments last: when a new one could not be
        // started, the previous one is still the one that serves
        if (!args.autoInactive && !deactivateOnFinish) {
          const deactivateResults = await Promise.allSettled(
            oldestByEnvironment(
              startedDeployments.filter(({status}) => status === 'in_progress')
            ).map(([env, id]) => deactivateEnvironment(context, env, id))
          )
          reportSettledResults(
            deactivateResults,
            'Deactivate environments',
            !args.continueOnError
          )
        }

        await summary
          .addHeading('Deployment Started', 3)
          .addTable([
            [
              {data: 'Environment', header: true},
              {data: 'ID', header: true},
              {data: 'Ref', header: true},
              {data: 'Status', header: true}
            ],
            ...startedDeployments.map(d => [
              d.environment,
              String(d.id),
              args.gitRef,
              d.status
            ])
          ])
          .write()
        break
      }

      case Step.Finish: {
        const args: FinishStepArgs = {
          ...context.coreArgs,
          status: getInput('status', {
            required: true
          }).toLowerCase() as DeploymentStatus,
          deployment: getInput('deployment_id', {required: true}),
          envURL: getInput('env_url', {required: false})
        }

        if (args.isDebug) {
          console.log(`'${step}' arguments`, args)
        }

        let environmentsUrl: string[] | undefined

        if (args.envURL) {
          environmentsUrl = parseArrayOrString(args.envURL)
          const invalidUrls = environmentsUrl.filter(url => !isValidUrl(url))
          if (invalidUrls.length > 0) {
            error(`Invalid environment URL(s): ${invalidUrls.join(', ')}`)
            throw new Error(
              `Invalid environment URL(s): ${invalidUrls.join(', ')}`
            )
          }
        }

        if (!isValidDeploymentStatus(args.status)) {
          error(`unexpected status ${args.status}`)
          throw new Error(
            `Invalid status: "${args.status}". Valid values: success, failure, cancelled, error, inactive, in_progress, queued, pending`
          )
        }

        if (args.isDebug) {
          console.log(
            `finishing deployment for ${args.deployment} with status ${args.status}`
          )
        }

        // 'cancelled' is accepted for backward compatibility but is not a
        // GitHub API status: it is mapped to 'inactive' before calling the API
        const newStatus: GitHubApiDeploymentStatus = toApiDeploymentStatus(
          args.status
        )

        const deployments = parseDeploymentIds(args.deployment)

        if (deployments.length === 0) {
          throw new Error(
            'deployment_id is an empty list: there is no deployment to finish'
          )
        }

        if (environmentsUrl) {
          environmentsUrl = pairUrls(deployments, environmentsUrl)
        }

        if (args.dryRun) {
          console.log(
            `[dry-run] would set status "${newStatus}" for ${deployments.length} deployment(s)`
          )
          const replaced = deployments.flatMap(
            dep => dep.deactivate_previous ?? []
          )
          if (newStatus === 'success' && replaced.length > 0) {
            console.log(
              `[dry-run] would deactivate the previous deployments of: ${replaced.join(', ')}`
            )
          }
          setOutput(
            'deployment_id',
            JSON.stringify(
              deployments.map(dep => ({id: dep.id, status: newStatus}))
            )
          )
          await summary
            .addHeading(`[Dry Run] Deployment Finished (${newStatus})`, 3)
            .addTable([
              [
                {data: 'ID', header: true},
                {data: 'Status', header: true}
              ],
              ...deployments.map(dep => [dep.id, newStatus])
            ])
            .write()
          break
        }

        const invalidIds = deployments
          .map(dep => dep.id)
          // Above 2^53 a number is rounded: the id of another deployment
          .filter(id => !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)))
        if (invalidIds.length > 0) {
          error(`Invalid deployment id(s): ${invalidIds.join(', ')}`)
          throw new Error(
            `Invalid deployment id(s): ${invalidIds.join(', ')}. Deployment ids must be numeric, and below 2^53.`
          )
        }

        const results = await Promise.allSettled(
          deployments.map((dep, i) =>
            withRetry(() =>
              github.rest.repos.createDeploymentStatus({
                owner: context.owner,
                repo: context.repo,
                deployment_id: Number(dep.id),
                state: newStatus,
                description: args.desc,
                environment_url: environmentsUrl
                  ? environmentsUrl[i]
                  : isValidUrl(dep.deployment_url)
                    ? dep.deployment_url
                    : '',
                log_url: args.logsURL
              })
            )
          )
        )

        // Only report the target status for deployments whose update
        // actually succeeded; failed updates are reported as 'unknown'
        const finishedDeployments = deployments.map((dep, i) => ({
          id: dep.id,
          status: results[i].status === 'fulfilled' ? newStatus : 'unknown'
        }))

        const replaced =
          newStatus === 'success'
            ? deployments.flatMap((dep, i) =>
                dep.deactivate_previous && results[i].status === 'fulfilled'
                  ? [{environment: dep.deactivate_previous, id: Number(dep.id)}]
                  : []
              )
            : []
        const deactivateResults = await Promise.allSettled(
          oldestByEnvironment(replaced).map(([env, id]) =>
            deactivateEnvironment(context, env, id)
          )
        )

        reportSettledResults(
          results,
          'Update deployment statuses',
          !args.continueOnError
        )

        setOutput('deployment_id', JSON.stringify(finishedDeployments))

        reportSettledResults(
          deactivateResults,
          'Deactivate environments',
          !args.continueOnError
        )

        await summary
          .addHeading(`Deployment Finished (${newStatus})`, 3)
          .addTable([
            [
              {data: 'ID', header: true},
              {data: 'Status', header: true},
              {data: 'URL', header: true}
            ],
            ...finishedDeployments.map((dep, i) => [
              dep.id,
              dep.status,
              environmentsUrl?.[i] || '-'
            ])
          ])
          .write()
        break
      }

      case Step.DeactivateEnv: {
        const args: EnvStepArgs = {
          ...context.coreArgs,
          environment: getInput('env', {required: true})
        }

        if (args.isDebug) {
          console.log(`'${step}' arguments`, args)
        }

        const environments = checkEnvironmentNames(
          parseArrayOrString(args.environment)
        )

        if (environments.length === 0) {
          console.log('env is an empty list: nothing to deactivate')
          break
        }

        if (args.dryRun) {
          console.log(
            `[dry-run] would deactivate environments: ${environments.join(', ')}`
          )
          await summary
            .addHeading('[Dry Run] Environments Deactivated', 3)
            .addRaw(environments.join(', '))
            .write()
          break
        }

        const results = await Promise.allSettled(
          environments.map(env => deactivateEnvironment(context, env))
        )

        reportSettledResults(
          results,
          'Deactivate environments',
          !args.continueOnError
        )
        await summary
          .addHeading('Environments Deactivated', 3)
          .addRaw(succeeded(environments, results))
          .write()
        break
      }

      case Step.DeleteEnv: {
        const args: EnvStepArgs = {
          ...context.coreArgs,
          environment: getInput('env', {required: true})
        }

        if (args.isDebug) {
          console.log(`'${step}' arguments`, args)
        }

        const environments = checkEnvironmentNames(
          parseArrayOrString(args.environment)
        )

        if (environments.length === 0) {
          console.log('env is an empty list: nothing to delete')
          break
        }

        if (args.dryRun) {
          console.log(
            `[dry-run] would delete environments: ${environments.join(', ')}`
          )
          await summary
            .addHeading('[Dry Run] Environments Deleted', 3)
            .addRaw(environments.join(', '))
            .write()
          break
        }

        const deleteResults = await Promise.allSettled(
          environments.map(env =>
            withRetry(() =>
              github.rest.repos.deleteAnEnvironment({
                owner: context.owner,
                repo: context.repo,
                environment_name: env
              })
            )
          )
        )

        reportSettledResults(
          deleteResults,
          'Delete environments',
          !args.continueOnError
        )
        await summary
          .addHeading('Environments Deleted', 3)
          .addRaw(succeeded(environments, deleteResults))
          .write()
        break
      }

      case Step.GetEnv: {
        const args: GetEnvStepArgs = {
          ...context.coreArgs,
          gitRef: getInput('ref') || context.ref
        }

        if (args.isDebug) {
          console.log(`'${step}' arguments`, args)
        }

        const env = await getEnvByRef(context, args.gitRef)

        if (args.isDebug) {
          console.log(`Deployment by environment for ${args.gitRef} branch :`)
          console.log(env)
        }

        setOutput('env', JSON.stringify(env))
        await summary
          .addHeading('Environments Found', 3)
          .addRaw(
            env.length > 0
              ? env.join(', ')
              : `No environments found for ref \`${args.gitRef}\``
          )
          .write()
        break
      }

      default:
        setFailed(`unknown step type ${step}`)
    }
  } catch (err) {
    setFailed(`unexpected error encountered: ${err}`)
  }
}
