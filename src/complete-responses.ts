import {GitHub} from '@actions/github/lib/utils'

/**
 * Makes an incomplete answer an error. Octokit hides two of them: its
 * pagination reads HTTP 409 as an empty last page, and a JSON body that cannot
 * be parsed becomes an empty string, then an empty list.
 */
export function failOnIncompleteResponses(
  client: InstanceType<typeof GitHub>
): void {
  client.hook.wrap('request', async (request, options) => {
    const target = `${options.method} ${options.url}`
    let response
    try {
      response = await request(options)
    } catch (err) {
      if ((err as {status?: unknown}).status === 409) {
        throw new Error(`${target} failed: HTTP 409 ${(err as Error).message}`)
      }
      throw err
    }
    if (
      typeof response.data === 'string' &&
      (response.headers['content-type'] ?? '').includes('application/json')
    ) {
      throw new Error(`${target} returned a response that is not valid JSON`)
    }
    return response
  })
}
