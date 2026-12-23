/// <reference types="@types/jest" />

// Runs dist/index.js like a runner does, against a local HTTP server that
// stands for the GitHub API. No network, no real token.

import {spawn} from 'child_process'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'fs'
import {createServer, type Server} from 'http'
import type {AddressInfo} from 'net'
import {tmpdir} from 'os'
import {join} from 'path'
import {parse} from 'yaml'

const bundle = join(__dirname, '..', 'dist', 'index.js')

interface ApiCall {
  method: string
  path: string
  query: URLSearchParams
  body: Record<string, unknown>
}
interface Reply {
  status?: number
  body?: unknown
  /** Sent as is, to stand for a broken answer */
  raw?: string
  next?: boolean
}
type Handler = (call: ApiCall) => Reply | undefined

let server: Server
let folder: string
let calls: ApiCall[]
let handler: Handler

const REPO = '/repos/acme/demo'

/** An API that works: each creation gets the next id, starting at 101. */
function defaultReply(call: ApiCall): Reply {
  const route = `${call.method} ${call.path}`
  if (route === `POST ${REPO}/deployments`) {
    const created = calls.filter(
      ({method, path}) => method === 'POST' && path === `${REPO}/deployments`
    ).length
    return {
      status: 201,
      body: {id: 100 + created, environment: call.body.environment}
    }
  }
  if (/^POST .*\/statuses$/.test(route)) return {status: 201, body: {id: 1}}
  if (call.method === 'DELETE') return {status: 204}
  return {body: []}
}

beforeAll(async () => {
  server = createServer((request, response) => {
    let text = ''
    request.on('data', chunk => (text += chunk))
    request.on('end', () => {
      const url = new URL(request.url as string, 'http://localhost')
      const call = {
        method: request.method as string,
        path: url.pathname,
        query: url.searchParams,
        body: text ? JSON.parse(text) : {}
      }
      calls.push(call)
      const reply = handler(call) ?? defaultReply(call)
      const headers: Record<string, string> = {
        'content-type': 'application/json; charset=utf-8'
      }
      if (reply.next) {
        url.searchParams.set(
          'page',
          String(Number(url.searchParams.get('page') ?? 1) + 1)
        )
        headers.link = `<${origin()}${url.pathname}${url.search}>; rel="next"`
      }
      if (reply.status === 204) {
        response.writeHead(204)
        response.end()
        return
      }
      response.writeHead(reply.status ?? 200, headers)
      response.end(reply.raw ?? JSON.stringify(reply.body))
    })
  })
  await new Promise<void>(resolve =>
    server.listen(0, '127.0.0.1', () => resolve())
  )
})

afterAll(async () => {
  await new Promise(resolve => server.close(resolve))
})

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'multi-deployments-'))
  calls = []
  handler = () => undefined
})

afterEach(() => {
  rmSync(folder, {recursive: true, force: true})
})

function origin(): string {
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

interface Result {
  code: number | null
  log: string
  outputs: Record<string, string>
}

async function runAction(inputs: Record<string, string>): Promise<Result> {
  const outputFile = join(folder, 'output')
  const summaryFile = join(folder, 'summary')
  writeFileSync(outputFile, '')
  writeFileSync(summaryFile, '')

  const child = spawn(process.execPath, [bundle], {
    cwd: folder,
    env: {
      PATH: process.env.PATH,
      HOME: folder,
      GITHUB_API_URL: origin(),
      GITHUB_REPOSITORY: 'acme/demo',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: 'abc123',
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      ...Object.fromEntries(
        Object.entries({token: 'dummy', ...inputs}).map(([name, value]) => [
          `INPUT_${name.toUpperCase()}`,
          value
        ])
      )
    }
  })
  let log = ''
  child.stdout.on('data', chunk => (log += chunk))
  child.stderr.on('data', chunk => (log += chunk))
  const code = await new Promise<number | null>(resolve =>
    child.on('close', resolve)
  )
  const outputs: Record<string, string> = {}
  for (const [, name, , value] of readFileSync(outputFile, 'utf8').matchAll(
    /^(\w+)<<(\S+)\n([\s\S]*?)\n\2$/gm
  )) {
    outputs[name] = value
  }
  return {code, log, outputs}
}

function writes(): string[] {
  return calls
    .filter(({method}) => method !== 'GET')
    .map(({method, path, body}) =>
      [method, path.replace(REPO, ''), body.environment ?? body.state]
        .filter(Boolean)
        .join(' ')
    )
}

/** The action steps of the n-th README example, with their expressions replaced. */
function exampleStep(
  block: number,
  step: string,
  values: Record<string, string>
): Record<string, string> {
  const readme = readFileSync(join(__dirname, '..', 'README.md'), 'utf8')
  const document = parse(
    [...readme.matchAll(/^```yml\n([\s\S]*?)^```$/gm)][block - 1][1]
  )
  const steps = Array.isArray(document)
    ? document
    : // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Object.values<any>(document.jobs)[0].steps
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const inputs = steps.find((s: any) => s.with?.step === step).with
  return Object.fromEntries(
    Object.entries<string>(inputs).map(([name, value]) => [
      name,
      value.replace(/\$\{\{ (.*?) \}\}/g, (_, key) => values[key] ?? 'dummy')
    ])
  )
}

jest.setTimeout(60000)

describe('delete-env', () => {
  it.each(['..', '.', '["staging", ".."]', '[""]', '["staging", null]'])(
    'should send nothing for the environment %s',
    async env => {
      const result = await runAction({step: 'delete-env', env})

      expect(calls).toEqual([])
      expect(result.code).toBe(1)
      expect(result.log).toContain('Invalid environment name')
    }
  )

  it('should encode the name in the path', async () => {
    const result = await runAction({
      step: 'delete-env',
      env: '["a/../..", "%2e%2e", "preview é"]'
    })

    expect(result.code).toBe(0)
    expect(writes().sort()).toEqual([
      'DELETE /environments/%252e%252e',
      'DELETE /environments/a%2F..%2F..',
      'DELETE /environments/preview%20%C3%A9'
    ])
  })

  it.each(['true', 'True', 'TRUE'])(
    'should delete nothing with dry_run=%s',
    async dry_run => {
      const result = await runAction({
        step: 'delete-env',
        env: 'production',
        dry_run
      })

      expect(calls).toEqual([])
      expect(result.code).toBe(0)
      expect(result.log).toContain('[dry-run] would delete')
    }
  )

  it.each(['yes', '1', 'tRue'])(
    'should stop when dry_run=%s is not a boolean',
    async dry_run => {
      const result = await runAction({
        step: 'delete-env',
        env: 'production',
        dry_run
      })

      expect(calls).toEqual([])
      expect(result.code).toBe(1)
      expect(result.log).toContain('Invalid value for dry_run')
    }
  )

  it.each(['False', 'false', ''])(
    'should delete with dry_run=%j',
    async dry_run => {
      const result = await runAction({
        step: 'delete-env',
        env: 'staging',
        dry_run
      })

      expect(result.code).toBe(0)
      expect(writes()).toEqual(['DELETE /environments/staging'])
    }
  )

  it.each(['acme/another/typo', 'acme/..', '../demo', 'acme/', 'acme'])(
    'should send nothing to the repository %s',
    async repository => {
      const result = await runAction({
        step: 'delete-env',
        env: 'staging',
        repository
      })

      expect(calls).toEqual([])
      expect(result.code).toBe(1)
      expect(result.log).toContain('invalid target repository')
    }
  )
})

describe('incomplete lists', () => {
  const page = Array.from({length: 100}, (_, i) => ({
    id: i + 1,
    environment: `env-${i}`
  }))

  it.each([
    ['HTTP 409', {status: 409, body: {message: 'Conflict'}}],
    ['a truncated body', {raw: '[{"id": 101, "envir'}]
  ])('get-env should fail when page two is %s', async (_, reply) => {
    handler = ({query}) =>
      query.get('page') === '2' ? reply : {body: page, next: true}

    const result = await runAction({step: 'get-env'})

    expect(result.code).toBe(1)
    expect(result.outputs).toEqual({})
  })

  it('get-env should return every page', async () => {
    handler = ({query}) =>
      query.get('page') === '2'
        ? {body: [{id: 101, environment: 'last'}]}
        : {body: page, next: true}

    const result = await runAction({step: 'get-env'})

    expect(result.code).toBe(0)
    expect(JSON.parse(result.outputs.env)).toHaveLength(101)
  })

  it('deactivate-env should fail when the list cannot be read', async () => {
    handler = () => ({status: 409, body: {message: 'Conflict'}})

    const result = await runAction({step: 'deactivate-env', env: 'staging'})

    expect(result.code).toBe(1)
  })
})

describe('finish', () => {
  it.each([
    '[]',
    '[9007199254740993]',
    '["9007199254740993"]',
    '".."',
    '["1/../2"]'
  ])('should send nothing for the ids %s', async deployment_id => {
    const result = await runAction({
      step: 'finish',
      status: 'success',
      deployment_id
    })

    expect(calls).toEqual([])
    expect(result.code).toBe(1)
  })
})

describe('README examples', () => {
  it('should close the only deployment that could be created', async () => {
    handler = ({method, path, body}) =>
      method === 'POST' &&
      path === `${REPO}/deployments` &&
      body.environment === 'staging'
        ? {status: 422, body: {message: 'Unprocessable'}}
        : undefined

    const started = await runAction(exampleStep(1, 'start', {}))
    expect(started.code).toBe(1)
    const [{id}] = JSON.parse(started.outputs.deployment_id)

    calls = []
    const finished = await runAction(
      exampleStep(1, 'finish', {
        'job.status': 'failure',
        'steps.deployment.outputs.deployment_id': started.outputs.deployment_id
      })
    )

    expect(finished.code).toBe(0)
    expect(writes()).toEqual([`POST /deployments/${id}/statuses failure`])
    // the second URL of the example: the one of production
    expect(calls[0].body.environment_url).toBe('https://example.com')
  })

  const existing: Handler = ({method, path}) => {
    if (method !== 'GET') return undefined
    return path.endsWith('/statuses')
      ? {body: [{state: 'success'}]}
      : {body: [{id: 50, environment: 'production'}]}
  }

  it.each([
    [4, {}],
    [1, {env: 'production'}]
  ])(
    'example %i should keep the working deployment when the new one cannot be created',
    async (block, inputs) => {
      handler = call =>
        call.method === 'POST' && call.path === `${REPO}/deployments`
          ? {status: 503, body: {message: 'Unavailable'}}
          : existing(call)

      const result = await runAction({
        ...exampleStep(block, 'start', {}),
        ...inputs
      })

      expect(result.code).toBe(1)
      expect(writes()).toEqual(['POST /deployments production'])
    }
  )

  it.each(['success', 'failure'])(
    'should replace the production deployment on success only (%s)',
    async status => {
      handler = existing

      const started = await runAction(exampleStep(4, 'start', {}))
      expect(started.code).toBe(0)
      const [{id}] = JSON.parse(started.outputs.deployment_id)
      const finished = await runAction(
        exampleStep(4, 'finish', {
          'job.status': status,
          'steps.prod.outputs.deployment_id': started.outputs.deployment_id
        })
      )

      expect(finished.code).toBe(0)
      expect(writes()).toEqual([
        'POST /deployments production',
        `POST /deployments/${id}/statuses in_progress`,
        `POST /deployments/${id}/statuses ${status}`,
        ...(status === 'success'
          ? ['POST /deployments/50/statuses inactive']
          : [])
      ])
    }
  )

  it('should keep both deployments of a production environment listed twice', async () => {
    let ids: number[] = []
    handler = call =>
      call.method === 'GET' && !call.path.endsWith('/statuses')
        ? {body: [50, ...ids].map(id => ({id, environment: 'production'}))}
        : existing(call)

    const started = await runAction({
      ...exampleStep(4, 'start', {}),
      env: '["production","production"]'
    })
    expect(started.code).toBe(0)
    ids = JSON.parse(started.outputs.deployment_id).map(
      ({id}: {id: number}) => id
    )
    expect(ids).toEqual([101, 102])

    const finished = await runAction({
      ...exampleStep(4, 'finish', {
        'job.status': 'success',
        'steps.prod.outputs.deployment_id': started.outputs.deployment_id
      }),
      env_url: '["https://eu.example.com","https://us.example.com"]'
    })

    expect(finished.code).toBe(0)
    expect(writes().filter(write => write.endsWith('inactive'))).toEqual([
      'POST /deployments/50/statuses inactive'
    ])
  })
})
