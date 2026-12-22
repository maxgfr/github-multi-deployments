/// <reference types="@types/jest" />

const mockSummary = {
  addHeading: jest.fn().mockReturnThis(),
  addTable: jest.fn().mockReturnThis(),
  addRaw: jest.fn().mockReturnThis(),
  write: jest.fn().mockResolvedValue(undefined)
}

jest.mock('@actions/core', () => ({
  getInput: jest.fn(),
  setOutput: jest.fn(),
  error: jest.fn(),
  warning: jest.fn(),
  setFailed: jest.fn(),
  summary: mockSummary
}))

jest.mock('./deactivate', () => ({
  __esModule: true,
  default: jest.fn().mockResolvedValue({environment: 'test', count: 0})
}))

jest.mock('./get-env', () => ({
  __esModule: true,
  default: jest.fn().mockResolvedValue(['env1', 'env2'])
}))

jest.mock('./retry', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  withRetry: jest.fn((fn: () => Promise<any>) => fn())
}))

import {getInput, setOutput, setFailed, warning} from '@actions/core'
import {Step, run, parseArrayOrString, parseDeploymentIds} from './steps'
import deactivateEnvironment from './deactivate'
import getEnvByRef from './get-env'
import {withRetry} from './retry'
import type {DeploymentContext} from './context'

const mockGetInput = getInput as jest.Mock
const mockSetOutput = setOutput as jest.Mock
const mockSetFailed = setFailed as jest.Mock
const mockWithRetry = withRetry as jest.Mock

function mockInputs(inputs: Record<string, string>) {
  mockGetInput.mockImplementation(
    (name: string, options?: {required?: boolean}) => {
      const value = inputs[name] || ''
      if (options?.required && !value) {
        throw new Error(`Input required and not supplied: ${name}`)
      }
      return value
    }
  )
}

function createMockGithub() {
  return {
    rest: {
      repos: {
        createDeployment: jest.fn().mockResolvedValue({
          data: {
            id: 1,
            sha: 'abc123',
            ref: 'main',
            environment: 'test'
          }
        }),
        createDeploymentStatus: jest.fn().mockResolvedValue({}),
        listDeployments: jest.fn(),
        deleteAnEnvironment: jest.fn().mockResolvedValue({})
      }
    },
    paginate: jest.fn().mockResolvedValue([])
  }
}

function createMockContext(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  overrides: Record<string, any> = {}
): DeploymentContext {
  const github = overrides.github || createMockGithub()
  return {
    ref: 'refs/heads/main',
    sha: 'abc123',
    owner: 'test-owner',
    repo: 'test-repo',
    github,
    coreArgs: {
      logsURL: 'https://github.com/test-owner/test-repo/commit/abc123/checks',
      desc: 'test deployment',
      isDebug: false,
      dryRun: false,
      payload: undefined,
      autoInactive: false,
      transientEnvironment: true,
      productionEnvironment: false,
      continueOnError: false,
      ...overrides.coreArgs
    }
  } as DeploymentContext
}

describe('steps', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('parseArrayOrString', () => {
    it('should parse JSON array', () => {
      expect(parseArrayOrString('["a", "b", "c"]')).toEqual(['a', 'b', 'c'])
    })

    it('should return single element for plain string', () => {
      expect(parseArrayOrString('hello')).toEqual(['hello'])
    })

    it('should return an empty list for the empty array get-env outputs', () => {
      expect(parseArrayOrString('[]')).toEqual([])
    })

    it('should return input as single element for non-array JSON', () => {
      expect(parseArrayOrString('"hello"')).toEqual(['"hello"'])
    })

    it('should handle single element array', () => {
      expect(parseArrayOrString('["only"]')).toEqual(['only'])
    })

    it('should handle array with spaces', () => {
      expect(parseArrayOrString('["env A", "env B"]')).toEqual([
        'env A',
        'env B'
      ])
    })
  })

  describe('parseDeploymentIds', () => {
    it('should parse single number', () => {
      expect(parseDeploymentIds('123')).toEqual([
        {id: '123', deployment_url: ''}
      ])
    })

    it('should parse single JSON string', () => {
      expect(parseDeploymentIds('"abc"')).toEqual([
        {id: 'abc', deployment_url: ''}
      ])
    })

    it('should parse array of numbers', () => {
      expect(parseDeploymentIds('[1, 2, 3]')).toEqual([
        {id: '1', deployment_url: ''},
        {id: '2', deployment_url: ''},
        {id: '3', deployment_url: ''}
      ])
    })

    it('should parse array of objects', () => {
      const input = JSON.stringify([
        {id: '1', deployment_url: 'https://a.com'},
        {id: '2', deployment_url: 'https://b.com'}
      ])
      expect(parseDeploymentIds(input)).toEqual([
        {id: '1', deployment_url: 'https://a.com'},
        {id: '2', deployment_url: 'https://b.com'}
      ])
    })

    it('should parse single object', () => {
      const input = JSON.stringify({
        id: '1',
        deployment_url: 'https://a.com'
      })
      expect(parseDeploymentIds(input)).toEqual([
        {id: '1', deployment_url: 'https://a.com'}
      ])
    })

    it('should throw for object missing id field', () => {
      const input = JSON.stringify({deployment_url: 'https://a.com'})
      expect(() => parseDeploymentIds(input)).toThrow(
        "Deployment object missing required 'id' field"
      )
    })

    it('should throw for array element missing id field', () => {
      const input = JSON.stringify([{deployment_url: 'https://a.com'}])
      expect(() => parseDeploymentIds(input)).toThrow(
        "Deployment object missing required 'id' field"
      )
    })

    it('should throw for invalid JSON', () => {
      expect(() => parseDeploymentIds('not-json')).toThrow(
        'Failed to parse deployment_id as JSON'
      )
    })

    it('should handle object with numeric id', () => {
      const input = JSON.stringify({
        id: 42,
        deployment_url: 'https://a.com'
      })
      expect(parseDeploymentIds(input)).toEqual([
        {id: '42', deployment_url: 'https://a.com'}
      ])
    })

    it('should default deployment_url to empty string when missing', () => {
      const input = JSON.stringify({id: '1'})
      expect(parseDeploymentIds(input)).toEqual([{id: '1', deployment_url: ''}])
    })

    it('should handle mixed array of numbers and objects', () => {
      const input = JSON.stringify([
        1,
        {id: '2', deployment_url: 'https://b.com'},
        3
      ])
      expect(parseDeploymentIds(input)).toEqual([
        {id: '1', deployment_url: ''},
        {id: '2', deployment_url: 'https://b.com'},
        {id: '3', deployment_url: ''}
      ])
    })

    it('should throw for boolean JSON value', () => {
      expect(() => parseDeploymentIds('true')).toThrow(
        'Invalid deployment_id format'
      )
    })

    it('should throw for null JSON value', () => {
      expect(() => parseDeploymentIds('null')).toThrow(
        'Invalid deployment_id format'
      )
    })

    it('should throw for null element in array', () => {
      expect(() => parseDeploymentIds('[null]')).toThrow(
        'Invalid deployment data'
      )
    })
  })

  describe('run - Start step', () => {
    it('should create deployment for single environment', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({env: 'staging', ref: 'main'})

      await run(Step.Start, context)

      // only the deployments older than the new one
      expect(deactivateEnvironment).toHaveBeenCalledWith(context, 'staging', 1)
      expect(mockGithub.rest.repos.createDeployment).toHaveBeenCalledWith(
        expect.objectContaining({
          environment: 'staging',
          ref: 'main',
          payload: ''
        })
      )
      expect(mockGithub.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          deployment_id: 1,
          state: 'in_progress'
        })
      )
      expect(mockSetOutput).toHaveBeenCalledWith(
        'deployment_id',
        expect.any(String)
      )
      expect(mockSetOutput).toHaveBeenCalledWith('env', 'staging')
    })

    it('should create deployments for multiple environments', async () => {
      const mockGithub = createMockGithub()
      let id = 0
      mockGithub.rest.repos.createDeployment.mockImplementation(async () => ({
        data: {
          id: ++id,
          sha: 'abc123',
          ref: 'main',
          environment: 'test'
        }
      }))
      const context = createMockContext({github: mockGithub})

      mockInputs({env: '["staging", "production"]', ref: 'main'})

      await run(Step.Start, context)

      expect(deactivateEnvironment).toHaveBeenCalledTimes(2)
      expect(mockGithub.rest.repos.createDeployment).toHaveBeenCalledTimes(2)
      expect(
        mockGithub.rest.repos.createDeploymentStatus
      ).toHaveBeenCalledTimes(2)
    })

    it('should skip deactivation when auto_inactive is enabled', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {autoInactive: true}
      })

      mockInputs({env: 'staging', ref: 'main'})

      await run(Step.Start, context)

      expect(deactivateEnvironment).not.toHaveBeenCalled()
      expect(mockGithub.rest.repos.createDeployment).toHaveBeenCalledWith(
        // it is a parameter of deployment statuses: here GitHub ignores it
        expect.not.objectContaining({auto_inactive: expect.anything()})
      )
    })

    it.each([
      [{transientEnvironment: true}, true],
      [{transientEnvironment: false, productionEnvironment: true}, true],
      [{transientEnvironment: false}, false]
    ])(
      'should warn when auto_inactive cannot work (%j)',
      async (flags, warned) => {
        mockInputs({env: 'production', ref: 'main'})
        await run(
          Step.Start,
          createMockContext({coreArgs: {autoInactive: true, ...flags}})
        )
        expect((warning as jest.Mock).mock.calls.length > 0).toBe(warned)
        expect(mockSetFailed).not.toHaveBeenCalled()
      }
    )

    it('should not create a deployment for an empty list of environments', async () => {
      const context = createMockContext()
      mockInputs({env: '[]', ref: 'main'})
      await run(Step.Start, context)
      expect(context.github.rest.repos.createDeployment).not.toHaveBeenCalled()
      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('empty list')
      )
    })

    it('should output the deployments that exist when the step fails', async () => {
      const mockGithub = createMockGithub()
      mockGithub.rest.repos.createDeployment
        .mockResolvedValueOnce({data: {id: 7}})
        .mockRejectedValueOnce(new Error('API error'))
      mockInputs({env: '["a","b"]', ref: 'main'})
      await run(Step.Start, createMockContext({github: mockGithub}))
      expect(mockSetFailed).toHaveBeenCalled()
      expect(mockSetOutput).toHaveBeenCalledWith(
        'deployment_id',
        JSON.stringify([
          {
            id: 7,
            environment: 'a',
            status: 'unknown',
            env_index: 0,
            env_count: 2
          }
        ])
      )

      jest.clearAllMocks()
      const statusFails = createMockGithub()
      statusFails.rest.repos.createDeploymentStatus.mockRejectedValue(
        new Error('API error')
      )
      mockInputs({env: 'a', ref: 'main'})
      await run(Step.Start, createMockContext({github: statusFails}))
      expect(mockSetFailed).toHaveBeenCalled()
      expect(mockSetOutput).toHaveBeenCalledWith(
        'deployment_id',
        expect.stringContaining('"status":"unknown"')
      )
    })

    it('should pass payload to createDeployment', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {payload: '{"version": "1.0.0"}'}
      })

      mockInputs({env: 'staging', ref: 'main'})

      await run(Step.Start, context)

      expect(mockGithub.rest.repos.createDeployment).toHaveBeenCalledWith(
        expect.objectContaining({payload: '{"version": "1.0.0"}'})
      )
    })

    it('should handle dry-run mode', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {dryRun: true}
      })

      mockInputs({env: '["staging", "production"]', ref: 'main'})

      await run(Step.Start, context)

      expect(deactivateEnvironment).not.toHaveBeenCalled()
      expect(mockGithub.rest.repos.createDeployment).not.toHaveBeenCalled()
      expect(mockSetOutput).toHaveBeenCalledWith(
        'deployment_id',
        expect.stringContaining('dry-run')
      )
      expect(mockSetOutput).toHaveBeenCalledWith(
        'env',
        '["staging", "production"]'
      )
    })

    it('should use context ref when ref input is empty', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({env: 'staging'})

      await run(Step.Start, context)

      expect(mockGithub.rest.repos.createDeployment).toHaveBeenCalledWith(
        expect.objectContaining({ref: 'refs/heads/main'})
      )
    })

    it('should fail when deployment creation fails', async () => {
      const mockGithub = createMockGithub()
      mockGithub.rest.repos.createDeployment.mockRejectedValue(
        new Error('API error')
      )
      const context = createMockContext({github: mockGithub})

      mockInputs({env: 'staging', ref: 'main'})

      await run(Step.Start, context)

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('unexpected error')
      )
    })

    it('should fail when env is not provided', async () => {
      const context = createMockContext()
      mockInputs({})

      await run(Step.Start, context)

      expect(mockSetFailed).toHaveBeenCalled()
    })

    it('should log debug info when isDebug is true', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {isDebug: true}
      })
      mockInputs({env: 'staging', ref: 'main'})

      await run(Step.Start, context)

      expect(mockGithub.rest.repos.createDeployment).toHaveBeenCalled()
      expect(mockSetOutput).toHaveBeenCalledWith('env', 'staging')
    })

    it('should write job summary', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})
      mockInputs({env: 'staging', ref: 'main'})

      await run(Step.Start, context)

      expect(mockSummary.addHeading).toHaveBeenCalledWith(
        'Deployment Started',
        3
      )
      expect(mockSummary.addTable).toHaveBeenCalled()
      expect(mockSummary.write).toHaveBeenCalled()
    })

    it('should write dry-run job summary', async () => {
      const context = createMockContext({coreArgs: {dryRun: true}})
      mockInputs({env: '["a", "b"]', ref: 'main'})

      await run(Step.Start, context)

      expect(mockSummary.addHeading).toHaveBeenCalledWith(
        '[Dry Run] Deployment Started',
        3
      )
      expect(mockSummary.write).toHaveBeenCalled()
    })

    it('should fail when status creation fails', async () => {
      const mockGithub = createMockGithub()
      mockGithub.rest.repos.createDeploymentStatus.mockRejectedValue(
        new Error('Status API error')
      )
      const context = createMockContext({github: mockGithub})
      mockInputs({env: 'staging', ref: 'main'})

      await run(Step.Start, context)

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('unexpected error')
      )
    })

    it('should fail when deactivation fails', async () => {
      ;(deactivateEnvironment as jest.Mock).mockRejectedValueOnce(
        new Error('Deactivation failed')
      )
      const context = createMockContext()
      mockInputs({env: 'staging', ref: 'main'})

      await run(Step.Start, context)

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('unexpected error')
      )
    })

    it('should pass transient and production environment flags', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {
          transientEnvironment: false,
          productionEnvironment: true
        }
      })
      mockInputs({env: 'production', ref: 'main'})

      await run(Step.Start, context)

      expect(mockGithub.rest.repos.createDeployment).toHaveBeenCalledWith(
        expect.objectContaining({
          transient_environment: false,
          production_environment: true
        })
      )
    })

    it('should continue with successful envs when continueOnError is true and some deployments fail', async () => {
      const mockGithub = createMockGithub()
      let callCount = 0
      mockGithub.rest.repos.createDeployment.mockImplementation(async () => {
        callCount++
        if (callCount === 1) throw new Error('env1 failed')
        return {
          data: {id: callCount, sha: 'abc', ref: 'main', environment: 'test'}
        }
      })
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {continueOnError: true}
      })
      mockInputs({env: '["envA", "envB"]', ref: 'main'})

      await run(Step.Start, context)

      // Should NOT fail - continues with successful deployment
      expect(mockSetFailed).not.toHaveBeenCalled()
      expect(
        mockGithub.rest.repos.createDeploymentStatus
      ).toHaveBeenCalledTimes(1)
      expect(mockSetOutput).toHaveBeenCalledWith(
        'deployment_id',
        expect.any(String)
      )
    })

    it('should still fail when ALL deployments fail even with continueOnError', async () => {
      const mockGithub = createMockGithub()
      mockGithub.rest.repos.createDeployment.mockRejectedValue(
        new Error('all fail')
      )
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {continueOnError: true}
      })
      mockInputs({env: '["envA", "envB"]', ref: 'main'})

      await run(Step.Start, context)

      expect(mockSetFailed).toHaveBeenCalled()
    })

    it('should warn but continue deactivation with continueOnError', async () => {
      ;(deactivateEnvironment as jest.Mock).mockRejectedValueOnce(
        new Error('deactivation failed')
      )
      const mockGithub = createMockGithub()
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {continueOnError: true}
      })
      mockInputs({env: 'staging', ref: 'main'})

      await run(Step.Start, context)

      // Should NOT fail - continue_on_error means deactivation failure is a warning
      expect(mockSetFailed).not.toHaveBeenCalled()
      expect(mockGithub.rest.repos.createDeployment).toHaveBeenCalled()
    })

    it('should fail on partial deactivation failure without continueOnError', async () => {
      ;(deactivateEnvironment as jest.Mock)
        .mockRejectedValueOnce(new Error('env1 deactivation failed'))
        .mockResolvedValueOnce({environment: 'env2', count: 0})
      const context = createMockContext()
      mockInputs({env: '["env1", "env2"]', ref: 'main'})

      await run(Step.Start, context)

      expect(mockSetFailed).toHaveBeenCalled()
    })

    it('should output environment names instead of a fake deployment_url', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})
      mockInputs({env: 'staging', ref: 'main'})

      await run(Step.Start, context)

      const outputCall = mockSetOutput.mock.calls.find(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (call: any[]) => call[0] === 'deployment_id'
      )
      expect(outputCall).toBeDefined()
      const output = JSON.parse(outputCall![1])
      expect(output).toHaveLength(1)
      expect(output[0].id).toBe(1)
      expect(output[0].environment).toBe('staging')
      expect(output[0].status).toBe('in_progress')
      expect(output[0].deployment_url).toBeUndefined()
    })

    it('should keep env/deployment pairs aligned with duplicate env names on partial failure', async () => {
      const mockGithub = createMockGithub()
      let callCount = 0
      mockGithub.rest.repos.createDeployment.mockImplementation(async () => {
        callCount++
        if (callCount === 1) throw new Error('first staging failed')
        return {
          data: {id: callCount, sha: 'abc', ref: 'main', environment: 'staging'}
        }
      })
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {continueOnError: true}
      })
      mockInputs({env: '["staging", "staging"]', ref: 'main'})

      await run(Step.Start, context)

      expect(mockSetFailed).not.toHaveBeenCalled()
      const outputCall = mockSetOutput.mock.calls.find(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (call: any[]) => call[0] === 'deployment_id'
      )
      const output = JSON.parse(outputCall![1])
      expect(output).toEqual([
        expect.objectContaining({
          id: 2,
          environment: 'staging',
          status: 'in_progress'
        })
      ])
    })

    it('should not report in_progress for deployments whose status creation failed with continueOnError', async () => {
      const mockGithub = createMockGithub()
      let id = 0
      mockGithub.rest.repos.createDeployment.mockImplementation(async () => ({
        data: {id: ++id, sha: 'abc123', ref: 'main', environment: 'test'}
      }))
      mockGithub.rest.repos.createDeploymentStatus
        .mockRejectedValueOnce(new Error('status failed'))
        .mockResolvedValueOnce({})
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {continueOnError: true}
      })
      mockInputs({env: '["envA", "envB"]', ref: 'main'})

      await run(Step.Start, context)

      expect(mockSetFailed).not.toHaveBeenCalled()
      const outputCall = mockSetOutput.mock.calls.find(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (call: any[]) => call[0] === 'deployment_id'
      )
      const output = JSON.parse(outputCall![1])
      expect(output).toEqual([
        expect.objectContaining({
          id: 1,
          environment: 'envA',
          status: 'unknown'
        }),
        expect.objectContaining({
          id: 2,
          environment: 'envB',
          status: 'in_progress'
        })
      ])
    })

    it('should not wrap createDeployment in withRetry', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})
      mockInputs({env: 'staging', ref: 'main'})

      await run(Step.Start, context)

      expect(mockGithub.rest.repos.createDeployment).toHaveBeenCalledTimes(1)
      // withRetry is only used for the (idempotent) status creation
      expect(mockWithRetry).toHaveBeenCalledTimes(1)
    })
  })

  describe('previous deployments', () => {
    function order(mock: unknown): number {
      return (mock as jest.Mock).mock.invocationCallOrder[0]
    }

    it('should deactivate them after the new deployment is started', async () => {
      const github = createMockGithub()
      mockInputs({env: 'staging', ref: 'main'})

      await run(Step.Start, createMockContext({github}))

      expect(order(deactivateEnvironment)).toBeGreaterThan(
        order(github.rest.repos.createDeploymentStatus)
      )
    })

    it.each(['createDeployment', 'createDeploymentStatus'] as const)(
      'should leave them when %s fails',
      async call => {
        const github = createMockGithub()
        github.rest.repos[call].mockRejectedValue(new Error('503'))
        mockInputs({env: 'staging', ref: 'main'})

        await run(Step.Start, createMockContext({github}))

        expect(mockSetFailed).toHaveBeenCalled()
        expect(deactivateEnvironment).not.toHaveBeenCalled()
      }
    )

    it('should leave those of the failed environment with continueOnError', async () => {
      const github = createMockGithub()
      github.rest.repos.createDeployment
        .mockRejectedValueOnce(new Error('503'))
        .mockResolvedValueOnce({data: {id: 9}})
      const context = createMockContext({
        github,
        coreArgs: {continueOnError: true}
      })
      mockInputs({env: '["a","b"]', ref: 'main'})

      await run(Step.Start, context)

      expect((deactivateEnvironment as jest.Mock).mock.calls).toEqual([
        [context, 'b', 9]
      ])
    })

    it('should leave those of a production environment until finish succeeds', async () => {
      const context = createMockContext({
        coreArgs: {productionEnvironment: true}
      })
      mockInputs({env: 'production', ref: 'main'})
      await run(Step.Start, context)

      expect(deactivateEnvironment).not.toHaveBeenCalled()
      const [, started] = mockSetOutput.mock.calls.find(
        ([name]) => name === 'deployment_id'
      ) as [string, string]

      for (const status of ['failure', 'cancelled', 'in_progress']) {
        mockInputs({status, deployment_id: started})
        await run(Step.Finish, context)
      }
      mockInputs({status: 'success', deployment_id: started})
      await run(Step.Finish, {
        ...context,
        coreArgs: {...context.coreArgs, dryRun: true}
      })
      expect(deactivateEnvironment).not.toHaveBeenCalled()

      await run(Step.Finish, context)
      expect((deactivateEnvironment as jest.Mock).mock.calls).toEqual([
        [context, 'production', 1]
      ])
      expect(mockSetFailed).not.toHaveBeenCalled()
    })

    it('should leave those of a production environment to GitHub with auto_inactive', async () => {
      const context = createMockContext({
        coreArgs: {productionEnvironment: true, autoInactive: true}
      })
      mockInputs({env: 'production', ref: 'main'})
      await run(Step.Start, context)

      expect(mockSetOutput).toHaveBeenCalledWith(
        'deployment_id',
        expect.not.stringContaining('deactivate_previous')
      )
    })
  })

  describe('environment names', () => {
    it.each([Step.Start, Step.DeactivateEnv, Step.DeleteEnv])(
      '%s should refuse unsafe names before any call',
      async step => {
        for (const dryRun of [false, true]) {
          for (const bad of ['.', '..', ' .. ', '', ' ', null, ['a']]) {
            jest.clearAllMocks()
            const context = createMockContext({coreArgs: {dryRun}})
            mockInputs({env: JSON.stringify(['staging', bad]), ref: 'main'})

            await run(step, context)

            expect(mockSetFailed).toHaveBeenCalledWith(
              expect.stringContaining('Invalid environment name')
            )
            const {createDeployment, deleteAnEnvironment} =
              context.github.rest.repos
            expect(createDeployment).not.toHaveBeenCalled()
            expect(deleteAnEnvironment).not.toHaveBeenCalled()
            expect(deactivateEnvironment).not.toHaveBeenCalled()
          }
        }
      }
    )

    it('should keep names that only look unusual', async () => {
      const context = createMockContext()
      const names = ['...', '..a', 'a/../b', 'preview é', 2024]
      mockInputs({env: JSON.stringify(names)})

      await run(Step.DeleteEnv, context)

      const {deleteAnEnvironment} = context.github.rest.repos
      expect(
        (deleteAnEnvironment as unknown as jest.Mock).mock.calls.map(
          ([args]) => args.environment_name
        )
      ).toEqual(names.map(String))
    })
  })

  describe('run - Finish step', () => {
    it.each([
      '9007199254740993',
      '["9007199254740993"]',
      '["1", {"id": "9007199254740993"}]',
      '[{"id": 1.5}]'
    ])(
      'should refuse %s, which would be the id of another deployment',
      async deployment_id => {
        const github = createMockGithub()
        mockInputs({status: 'success', deployment_id})

        await run(Step.Finish, createMockContext({github}))

        expect(github.rest.repos.createDeploymentStatus).not.toHaveBeenCalled()
        expect(mockSetFailed).toHaveBeenCalledWith(
          expect.stringContaining('Invalid deployment id')
        )
      }
    )

    it.each([false, true])(
      'should refuse an empty list of deployments (dry run: %s)',
      async dryRun => {
        mockInputs({status: 'success', deployment_id: '[]'})

        await run(Step.Finish, createMockContext({coreArgs: {dryRun}}))

        expect(mockSetFailed).toHaveBeenCalledWith(
          expect.stringContaining('empty list')
        )
        expect(mockSetOutput).not.toHaveBeenCalled()
      }
    )

    it('should update deployment status to success', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([{id: '1', deployment_url: ''}]),
        env_url: 'https://example.com'
      })

      await run(Step.Finish, context)

      expect(mockGithub.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          deployment_id: 1,
          state: 'success',
          environment_url: 'https://example.com'
        })
      )
    })

    it('should map cancelled to inactive', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({
        status: 'cancelled',
        deployment_id: '1'
      })

      await run(Step.Finish, context)

      expect(mockGithub.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
        expect.objectContaining({state: 'inactive'})
      )
    })

    it('should throw for invalid status', async () => {
      const context = createMockContext()

      mockInputs({
        status: 'invalid-status',
        deployment_id: '1'
      })

      await run(Step.Finish, context)

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('unexpected error')
      )
    })

    it('should throw for length mismatch between deployment_id and env_url', async () => {
      const context = createMockContext()

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([
          {id: '1', deployment_url: ''},
          {id: '2', deployment_url: ''}
        ]),
        env_url: '["https://a.com"]'
      })

      await run(Step.Finish, context)

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('unexpected error')
      )
    })

    it('should handle dry-run mode', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {dryRun: true}
      })

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([{id: '1', deployment_url: ''}])
      })

      await run(Step.Finish, context)

      expect(
        mockGithub.rest.repos.createDeploymentStatus
      ).not.toHaveBeenCalled()
      expect(mockSetOutput).toHaveBeenCalledWith(
        'deployment_id',
        expect.stringContaining('"status":"success"')
      )
    })

    it('should accept non-numeric dry-run ids in dry-run mode', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {dryRun: true}
      })

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([
          {id: 'dry-run-0', environment: 'staging'},
          {id: 'dry-run-1', environment: 'production'}
        ])
      })

      await run(Step.Finish, context)

      expect(mockSetFailed).not.toHaveBeenCalled()
      expect(
        mockGithub.rest.repos.createDeploymentStatus
      ).not.toHaveBeenCalled()
      const outputCall = mockSetOutput.mock.calls.find(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (call: any[]) => call[0] === 'deployment_id'
      )
      expect(outputCall).toBeDefined()
      expect(JSON.parse(outputCall![1])).toEqual([
        {id: 'dry-run-0', status: 'success'},
        {id: 'dry-run-1', status: 'success'}
      ])
    })

    it('should set output with deployment statuses', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([
          {id: '1', deployment_url: ''},
          {id: '2', deployment_url: ''}
        ])
      })

      await run(Step.Finish, context)

      const outputCall = mockSetOutput.mock.calls.find(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (call: any[]) => call[0] === 'deployment_id'
      )
      expect(outputCall).toBeDefined()
      const output = JSON.parse(outputCall![1])
      expect(output).toEqual([
        {id: '1', status: 'success'},
        {id: '2', status: 'success'}
      ])
    })

    it('should use deployment_url as fallback when valid URL', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([
          {id: '1', deployment_url: 'https://preview.example.com'}
        ])
      })

      await run(Step.Finish, context)

      expect(mockGithub.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          environment_url: 'https://preview.example.com'
        })
      )
    })

    it('should not use invalid deployment_url as fallback', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([{id: '1', deployment_url: 'not-a-url'}])
      })

      await run(Step.Finish, context)

      expect(mockGithub.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          environment_url: ''
        })
      )
    })

    it('should set environment_url for non-success status when provided', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({
        status: 'failure',
        deployment_id: JSON.stringify([
          {id: '1', deployment_url: 'https://example.com'}
        ])
      })

      await run(Step.Finish, context)

      expect(mockGithub.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          state: 'failure',
          environment_url: 'https://example.com'
        })
      )
    })

    it('should set environment_url for in_progress status when env_url is provided', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({
        status: 'in_progress',
        deployment_id: '1',
        env_url: 'https://preview.example.com'
      })

      await run(Step.Finish, context)

      expect(mockGithub.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          state: 'in_progress',
          environment_url: 'https://preview.example.com'
        })
      )
    })

    it('should send empty environment_url when no URL is provided', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({
        status: 'failure',
        deployment_id: JSON.stringify([{id: '1', deployment_url: ''}])
      })

      await run(Step.Finish, context)

      expect(mockGithub.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          environment_url: ''
        })
      )
    })

    it('should fail when status is not provided', async () => {
      const context = createMockContext()
      mockInputs({deployment_id: '1'})

      await run(Step.Finish, context)

      expect(mockSetFailed).toHaveBeenCalled()
    })

    it('should fail when deployment_id is not provided', async () => {
      const context = createMockContext()
      mockInputs({status: 'success'})

      await run(Step.Finish, context)

      expect(mockSetFailed).toHaveBeenCalled()
    })

    it('should handle mixed-case status input', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({
        status: 'SUCCESS',
        deployment_id: JSON.stringify([{id: '1', deployment_url: ''}])
      })

      await run(Step.Finish, context)

      expect(mockGithub.rest.repos.createDeploymentStatus).toHaveBeenCalledWith(
        expect.objectContaining({state: 'success'})
      )
    })

    it('should warn but continue with continueOnError when status update fails', async () => {
      const mockGithub = createMockGithub()
      mockGithub.rest.repos.createDeploymentStatus.mockRejectedValue(
        new Error('API error')
      )
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {continueOnError: true}
      })

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([{id: '1', deployment_url: ''}])
      })

      await run(Step.Finish, context)

      // Should NOT fail - continueOnError turns errors into warnings
      expect(mockSetFailed).not.toHaveBeenCalled()
    })

    it('should reject non-numeric deployment ids', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({
        status: 'success',
        deployment_id: '"abc"'
      })

      await run(Step.Finish, context)

      expect(
        mockGithub.rest.repos.createDeploymentStatus
      ).not.toHaveBeenCalled()
      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('Invalid deployment id(s): abc')
      )
    })

    it('should reject partially numeric deployment ids in arrays', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([
          {id: '1', deployment_url: ''},
          {id: '12x', deployment_url: ''}
        ])
      })

      await run(Step.Finish, context)

      expect(
        mockGithub.rest.repos.createDeploymentStatus
      ).not.toHaveBeenCalled()
      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('Invalid deployment id(s): 12x')
      )
    })

    it('should report unknown status for deployments whose update failed with continueOnError', async () => {
      const mockGithub = createMockGithub()
      mockGithub.rest.repos.createDeploymentStatus
        .mockRejectedValueOnce(new Error('API error'))
        .mockResolvedValueOnce({})
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {continueOnError: true}
      })

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([
          {id: '1', deployment_url: ''},
          {id: '2', deployment_url: ''}
        ])
      })

      await run(Step.Finish, context)

      expect(mockSetFailed).not.toHaveBeenCalled()
      const outputCall = mockSetOutput.mock.calls.find(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (call: any[]) => call[0] === 'deployment_id'
      )
      const output = JSON.parse(outputCall![1])
      expect(output).toEqual([
        {id: '1', status: 'unknown'},
        {id: '2', status: 'success'}
      ])
    })

    it('should write job summary with status and URLs', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([{id: '1', deployment_url: ''}]),
        env_url: 'https://example.com'
      })

      await run(Step.Finish, context)

      expect(mockSummary.addHeading).toHaveBeenCalledWith(
        'Deployment Finished (success)',
        3
      )
      expect(mockSummary.addTable).toHaveBeenCalled()
      expect(mockSummary.write).toHaveBeenCalled()
    })

    it('should reject invalid env_url values', async () => {
      const context = createMockContext()

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([{id: '1', deployment_url: ''}]),
        env_url: '["not-a-valid-url"]'
      })

      await run(Step.Finish, context)

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('Invalid environment URL')
      )
    })

    it('should log debug info when isDebug is true', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {isDebug: true}
      })

      mockInputs({
        status: 'success',
        deployment_id: JSON.stringify([{id: '1', deployment_url: ''}])
      })

      await run(Step.Finish, context)

      expect(mockGithub.rest.repos.createDeploymentStatus).toHaveBeenCalled()
    })
  })

  describe('run - DeactivateEnv step', () => {
    it('should deactivate environments', async () => {
      const context = createMockContext()

      mockInputs({env: '["staging", "production"]'})

      await run(Step.DeactivateEnv, context)

      expect(deactivateEnvironment).toHaveBeenCalledTimes(2)
      expect(deactivateEnvironment).toHaveBeenCalledWith(context, 'staging')
      expect(deactivateEnvironment).toHaveBeenCalledWith(context, 'production')
    })

    it('should deactivate single environment', async () => {
      const context = createMockContext()

      mockInputs({env: 'staging'})

      await run(Step.DeactivateEnv, context)

      expect(deactivateEnvironment).toHaveBeenCalledTimes(1)
      expect(deactivateEnvironment).toHaveBeenCalledWith(context, 'staging')
    })

    it('should fail when env is not provided', async () => {
      const context = createMockContext()
      mockInputs({})

      await run(Step.DeactivateEnv, context)

      expect(mockSetFailed).toHaveBeenCalled()
      expect(deactivateEnvironment).not.toHaveBeenCalled()
    })

    it('should handle dry-run mode', async () => {
      const context = createMockContext({coreArgs: {dryRun: true}})

      mockInputs({env: 'staging'})

      await run(Step.DeactivateEnv, context)

      expect(deactivateEnvironment).not.toHaveBeenCalled()
    })

    it('should log debug info when isDebug is true', async () => {
      const context = createMockContext({coreArgs: {isDebug: true}})
      mockInputs({env: 'staging'})

      await run(Step.DeactivateEnv, context)

      expect(deactivateEnvironment).toHaveBeenCalledWith(context, 'staging')
    })
  })

  it.each([Step.DeactivateEnv, Step.DeleteEnv])(
    'should do nothing for an empty list of environments (%s)',
    async step => {
      const context = createMockContext()
      mockInputs({env: '[]'})
      await run(step, context)
      expect(deactivateEnvironment).not.toHaveBeenCalled()
      expect(
        context.github.rest.repos.deleteAnEnvironment
      ).not.toHaveBeenCalled()
      expect(mockSetFailed).not.toHaveBeenCalled()
    }
  )

  describe('run - DeleteEnv step', () => {
    it('should not list as deleted an environment that could not be', async () => {
      const mockGithub = createMockGithub()
      mockGithub.rest.repos.deleteAnEnvironment
        .mockRejectedValueOnce(new Error('403'))
        .mockResolvedValueOnce({})
      mockInputs({env: '["a","b"]'})
      await run(
        Step.DeleteEnv,
        createMockContext({
          github: mockGithub,
          coreArgs: {continueOnError: true}
        })
      )
      expect(mockSummary.addRaw).toHaveBeenCalledWith('b')
    })

    it('should delete environments', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})

      mockInputs({env: '["staging", "production"]'})

      await run(Step.DeleteEnv, context)

      expect(mockGithub.rest.repos.deleteAnEnvironment).toHaveBeenCalledTimes(2)
      expect(mockGithub.rest.repos.deleteAnEnvironment).toHaveBeenCalledWith({
        owner: 'test-owner',
        repo: 'test-repo',
        environment_name: 'staging'
      })
      expect(mockGithub.rest.repos.deleteAnEnvironment).toHaveBeenCalledWith({
        owner: 'test-owner',
        repo: 'test-repo',
        environment_name: 'production'
      })
    })

    it('should fail when env is not provided', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({github: mockGithub})
      mockInputs({})

      await run(Step.DeleteEnv, context)

      expect(mockSetFailed).toHaveBeenCalled()
      expect(mockGithub.rest.repos.deleteAnEnvironment).not.toHaveBeenCalled()
    })

    it('should handle dry-run mode', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {dryRun: true}
      })

      mockInputs({env: 'staging'})

      await run(Step.DeleteEnv, context)

      expect(mockGithub.rest.repos.deleteAnEnvironment).not.toHaveBeenCalled()
    })

    it('should log debug info when isDebug is true', async () => {
      const mockGithub = createMockGithub()
      const context = createMockContext({
        github: mockGithub,
        coreArgs: {isDebug: true}
      })
      mockInputs({env: 'staging'})

      await run(Step.DeleteEnv, context)

      expect(mockGithub.rest.repos.deleteAnEnvironment).toHaveBeenCalled()
    })
  })

  describe('run - GetEnv step', () => {
    it('should get environments for ref', async () => {
      const context = createMockContext()

      mockInputs({ref: 'feature-branch'})

      await run(Step.GetEnv, context)

      expect(getEnvByRef).toHaveBeenCalledWith(context, 'feature-branch')
      expect(mockSetOutput).toHaveBeenCalledWith(
        'env',
        JSON.stringify(['env1', 'env2'])
      )
    })

    it('should use context ref when ref input is empty', async () => {
      const context = createMockContext()

      mockInputs({})

      await run(Step.GetEnv, context)

      expect(getEnvByRef).toHaveBeenCalledWith(context, 'refs/heads/main')
    })

    it('should log debug info when isDebug is true', async () => {
      const context = createMockContext({coreArgs: {isDebug: true}})
      mockInputs({ref: 'main'})

      await run(Step.GetEnv, context)

      expect(getEnvByRef).toHaveBeenCalledWith(context, 'main')
      expect(mockSetOutput).toHaveBeenCalledWith('env', expect.any(String))
    })
  })

  describe('run - invalid step', () => {
    it('should fail for unknown step', async () => {
      const context = createMockContext()
      mockInputs({})

      await run('unknown' as Step, context)

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('unknown step type')
      )
    })
  })
})
