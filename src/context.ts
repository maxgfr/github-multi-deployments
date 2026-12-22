import {getInput} from '@actions/core'
import {context, getOctokit} from '@actions/github'
import {GitHub} from '@actions/github/lib/utils'
import {failOnIncompleteResponses} from './complete-responses'
import {getBoolean, parseRepository} from './inputs'
import type {CoreArgs} from './types'

/**
 * Deployment context containing all necessary information for deployment operations
 */
export interface DeploymentContext {
  /** Git reference (branch, tag, or SHA) */
  ref: string
  /** Commit SHA */
  sha: string
  /** Repository owner/organization */
  owner: string
  /** Repository name */
  repo: string
  /** Authenticated GitHub API client */
  github: InstanceType<typeof GitHub>
  /** Core arguments shared across all steps */
  coreArgs: CoreArgs
}

/**
 * Collects and validates deployment context from GitHub Actions environment.
 *
 * @returns Deployment context with GitHub client and repository information
 * @throws Error if the repository or a boolean input is invalid
 */
export function collectDeploymentContext(): DeploymentContext {
  const {sha} = context

  const customRepository = getInput('repository', {required: false})

  const {owner, repo} = parseRepository(
    customRepository || `${context.repo.owner}/${context.repo.repo}`
  )

  const github = getOctokit(getInput('token', {required: true}))
  failOnIncompleteResponses(github)

  return {
    ref: process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF || '',
    sha,
    owner,
    repo,
    github,
    coreArgs: {
      logsURL:
        getInput('log_url') ||
        // The commit belongs to the repository the workflow runs in, which is
        // not the target one when `repository` is set
        `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${context.repo.owner}/${context.repo.repo}/commit/${sha}/checks`,
      desc: getInput('desc'),
      isDebug: getBoolean('debug', false),
      dryRun: getBoolean('dry_run', false),
      payload: getInput('payload') || undefined,
      autoInactive: getBoolean('auto_inactive', false),
      transientEnvironment: getBoolean('transient_environment', true),
      productionEnvironment: getBoolean('production_environment', false),
      continueOnError: getBoolean('continue_on_error', false)
    }
  }
}
