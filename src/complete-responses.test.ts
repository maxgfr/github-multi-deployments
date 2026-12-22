/// <reference types="@types/jest" />

import {failOnIncompleteResponses} from './complete-responses'

type Wrapper = (
  request: () => Promise<unknown>,
  options: object
) => Promise<unknown>

function wrapped(request: () => Promise<unknown>): Promise<unknown> {
  let wrapper: Wrapper | undefined
  const client = {
    hook: {
      wrap: (_name: string, fn: Wrapper) => {
        wrapper = fn
      }
    }
  }
  failOnIncompleteResponses(
    client as unknown as Parameters<typeof failOnIncompleteResponses>[0]
  )
  return (wrapper as unknown as Wrapper)(request, {method: 'GET', url: '/x'})
}

describe('failOnIncompleteResponses', () => {
  const json = {'content-type': 'application/json; charset=utf-8'}

  it.each([
    {data: [], headers: json},
    {data: undefined, headers: {}},
    {data: 'plain', headers: {'content-type': 'text/plain'}}
  ])('should return complete responses', async response => {
    await expect(wrapped(async () => response)).resolves.toBe(response)
  })

  it('should fail when the JSON body could not be parsed', async () => {
    await expect(
      wrapped(async () => ({data: '', headers: json}))
    ).rejects.toThrow('GET /x returned a response that is not valid JSON')
  })

  it('should not let the pagination read HTTP 409 as the last page', async () => {
    const error = (await wrapped(async () => {
      throw Object.assign(new Error('Conflict'), {status: 409})
    }).catch(err => err)) as Error & {status?: number}

    expect(error.message).toBe('GET /x failed: HTTP 409 Conflict')
    expect(error.status).not.toBe(409)
  })

  it('should pass the other errors unchanged', async () => {
    const error = Object.assign(new Error('Not Found'), {status: 404})
    await expect(
      wrapped(async () => {
        throw error
      })
    ).rejects.toBe(error)
  })
})
