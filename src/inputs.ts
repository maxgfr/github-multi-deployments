import {getInput} from '@actions/core'

/**
 * Reads a boolean input: the forms of the YAML core schema that GitHub accepts,
 * and nothing else. A typo in `dry_run` must never mean "really do it".
 *
 * @param name - The name of the input
 * @param defaultValue - Used when the input is empty, as it is when a workflow
 *   passes an expression that has no value for the current event
 * @throws Error for any other value
 */
export function getBoolean(name: string, defaultValue: boolean): boolean {
  const value = getInput(name)
  if (value === '') return defaultValue
  if (['true', 'True', 'TRUE'].includes(value)) return true
  if (['false', 'False', 'FALSE'].includes(value)) return false
  throw new Error(
    `Invalid value for ${name}: "${value}". Use one of: true, True, TRUE, false, False, FALSE`
  )
}

/**
 * Splits `owner/repo`. Both names go into every API path, where `.` and `..`
 * would be resolved like in a file path and reach another endpoint.
 */
export function parseRepository(input: string): {owner: string; repo: string} {
  const [, owner, repo] = /^([\w.-]+)\/([\w.-]+)$/.exec(input) ?? []
  if (!owner || !repo || isDotSegment(owner) || isDotSegment(repo)) {
    throw new Error(
      `invalid target repository: "${input}". Expected format: owner/repo`
    )
  }
  return {owner, repo}
}

/**
 * Checks the names of the environments before any of them is touched.
 * An empty name would match every deployment of the repository, and `..` would
 * turn the deletion of an environment into the deletion of the repository.
 */
export function checkEnvironmentNames(environments: unknown[]): string[] {
  return environments.map(value => {
    const name = typeof value === 'number' ? String(value) : value
    if (
      typeof name !== 'string' ||
      name.trim() === '' ||
      isDotSegment(name.trim())
    ) {
      throw new Error(
        `Invalid environment name: ${JSON.stringify(value)}. Expected a non-empty string other than "." and ".."`
      )
    }
    return name
  })
}

function isDotSegment(value: string): boolean {
  return value === '.' || value === '..'
}
