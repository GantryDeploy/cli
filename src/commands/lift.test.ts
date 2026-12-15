import type { ChildProcess } from 'child_process'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { PassThrough } from 'stream'

import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MockInstance } from 'vitest'

import type { ResolveYamlResult } from '../lib/resolve-yaml'
import type {
  ArtifactUploadInputs,
  CliInputs,
  ContainerPushInputs,
  LocalBuildInputs,
  ObjectUploadInputs,
  TaskResult,
} from '../lib/tasks'

const mocks = vi.hoisted(() => ({
  graphqlRequest: vi.fn(),
  resolveYaml: vi.fn(),
  executeCliTask: vi.fn(),
  cleanStagingDir: vi.fn(),
  copyToStagingDir: vi.fn(),
  removeStagingDir: vi.fn(),
  runDocker: vi.fn(),
  spawn: vi.fn(),
  printError: vi.fn(),
  printHeading: vi.fn(),
  printWarning: vi.fn(),
  headCommit: vi.fn(),
  rebuildRefusal: vi.fn(),
  readAwsSecretDocuments: vi.fn(),
}))

vi.mock('../lib/clouds/aws-build-secrets', () => ({
  readAwsSecretDocuments: mocks.readAwsSecretDocuments,
}))

vi.mock('child_process', () => ({ spawn: mocks.spawn }))
vi.mock('../lib/git', () => ({
  headCommit: mocks.headCommit,
  rebuildRefusal: mocks.rebuildRefusal,
}))
vi.mock(import('../lib/client'), async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, graphqlRequest: mocks.graphqlRequest }
})
vi.mock(import('../lib/resolve-yaml'), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveYaml: mocks.resolveYaml,
}))
vi.mock('../lib/tasks', () => ({
  cleanStagingDir: mocks.cleanStagingDir,
  copyToStagingDir: mocks.copyToStagingDir,
  executeCliTask: mocks.executeCliTask,
  getStagingDirPath: (dir: string) => `${dir}/.gantry`,
  removeStagingDir: mocks.removeStagingDir,
}))
vi.mock(import('../lib/exec'), async (importOriginal) => ({
  ...(await importOriginal()),
  runDocker: mocks.runDocker,
}))
vi.mock('../lib/listr', () => ({
  resolveRenderer: () => 'silent',
  shouldUseFallbackRenderer: () => false,
}))
vi.mock(import('../lib/output'), async (importOriginal) => ({
  ...(await importOriginal()),
  printError: mocks.printError,
  printHeading: mocks.printHeading,
  printWarning: mocks.printWarning,
}))

const { GantryApiError } = await import('../lib/client')
const { envBlockedTitle, registerLiftCommand } = await import('./lift')
const { getPhaseDisplay } = await import('../lib/deployment-poll')

class ExitError extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${String(code)})`)
  }
}

type Handler = (variables: Record<string, unknown>) => unknown

const OBJECT_INPUTS: ObjectUploadInputs = {
  __typename: 'ObjectUploadCliInputs',
  stepId: 'step_1',
  sourcePath: 'dist',
  includePatterns: null,
  excludePatterns: null,
  source: null,
}

const OBJECT_RESULT: TaskResult = {
  outputs: { objectUpload: { uploadedFiles: 1, totalSize: 13, success: true } },
  fileResults: [{ path: 'index.html', hash: 'abc', success: true }],
}

const PENDING_STEP = {
  id: 'step_1',
  status: 'AWAITING_CLI',
  cliStatus: 'PENDING',
  executor: 'CLI',
  cliTask: 'object-upload',
  phase: 'UPLOADING',
}

const CLAIMED_STEP = { ...PENDING_STEP, cliInputs: OBJECT_INPUTS }

function deployment(overrides: Record<string, unknown> = {}) {
  return { id: 'dep_1', serviceName: 'web', status: 'RUNNING', steps: [], ...overrides }
}

function resolved(config: Record<string, unknown>, architecture = 'arm64'): ResolveYamlResult {
  return {
    ok: true,
    config,
    sourceYaml: '',
    resolvedYaml: '',
    variableProvenance: {},
    plan: { services: [], routing: [], builds: plannedBuilds(config, architecture) },
  }
}

function plannedBuilds(config: Record<string, unknown>, architecture: string) {
  const setup = config.setup as { builds?: Record<string, unknown> } | undefined
  return Object.keys(setup?.builds ?? {}).map((name) => ({ name, architecture }))
}

describe('lift command', () => {
  let workingDir: string
  let handlers: Record<string, Handler>
  let byVersion: unknown[][]
  let exitSpy: MockInstance
  let logSpy: MockInstance
  let onSpy: MockInstance
  let stderrSpy: MockInstance

  function sequence(...responses: unknown[][]) {
    byVersion = responses
  }

  function sigintHandler() {
    return onSpy.mock.calls.find(([event]) => event === 'SIGINT')?.[1] as () => void
  }

  function calls(operation: string) {
    return mocks.graphqlRequest.mock.calls.filter(([query]) =>
      (query as string).includes(operation)
    )
  }

  async function lift(args: string[] = []) {
    const program = new Command()
    program.exitOverride()
    registerLiftCommand(program)
    const run = program.parseAsync(['node', 'gantry', 'lift', ...args, '--cwd', workingDir])
    const state = { settled: false }
    const markSettled = () => {
      state.settled = true
    }
    run.then(markSettled, markSettled)
    for (let i = 0; i < 300 && !state.settled; i++) {
      await vi.advanceTimersByTimeAsync(2000)
    }
    await run
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    workingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gantry-lift-'))
    fs.writeFileSync(path.join(workingDir, 'gantry.yml'), 'type: project\nid: proj_1\n')

    for (const mock of Object.values(mocks)) mock.mockReset()
    mocks.copyToStagingDir.mockReturnValue([])
    mocks.executeCliTask.mockResolvedValue(OBJECT_RESULT)
    mocks.runDocker.mockResolvedValue(undefined)
    mocks.spawn.mockImplementation((() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough
        stderr: PassThrough
      }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      queueMicrotask(() => child.emit('close', 0))
      return child as unknown as ChildProcess
    }) as never)
    mocks.resolveYaml.mockResolvedValue(
      resolved({ type: 'project', environments: { production: {} } })
    )

    sequence(
      [deployment({ steps: [PENDING_STEP] })],
      [deployment({ steps: [PENDING_STEP] })],
      [
        deployment({ status: 'COMPLETE' }),
        { id: 'dep_r', scope: 'project-env', status: 'RUNNING' },
        { id: 'dep_t', deploymentType: 'teardown', status: 'RUNNING' },
      ]
    )
    handlers = {
      CreateVersion: () => ({
        createVersion: {
          success: true,
          versionId: 'ver_1',
          versionNumber: 3,
          projectId: 'p9ue62',
          projectSlug: 'shop',
        },
      }),
      StartLiftDeployment: () => ({
        startDeployment: {
          success: true,
          deployment: { id: 'dep_1', projectName: 'Shop', environmentName: 'production' },
          deploymentIds: ['dep_1'],
          versionId: 'ver_1',
        },
      }),
      DeploymentsByVersion: () => ({
        deploymentsByVersion: byVersion.length > 1 ? byVersion.shift() : byVersion[0],
      }),
      ClaimStep: () => ({ claimStep: { success: true, step: CLAIMED_STEP } }),
      CompleteCliStep: () => ({ completeCliStep: { success: true } }),
      FailCliStep: () => ({ failCliStep: { success: true } }),
      GetRoutingDeployment: () => ({ deployment: { id: 'dep_r', status: 'COMPLETE' } }),
      VersionRouteUrls: () => ({
        versionRouteUrls: [{ url: 'https://shop.example.com', path: '/', serviceName: 'web' }],
      }),
      VersionDnsRecords: () => ({
        versionDnsRecords: [
          {
            recordType: 'CNAME',
            name: 'shop.example.com',
            value: 'd1.cloudfront.net',
            managed: false,
          },
        ],
      }),
      CancelLiftDeployment: () => ({ cancelDeployment: { success: true } }),
      GetCleanupItems: () => ({ cleanupItems: [] }),
    }
    mocks.graphqlRequest.mockImplementation((query: string, variables: Record<string, unknown>) => {
      const operation = Object.keys(handlers).find(
        (name) => query.includes(`${name}(`) || query.includes(`${name} {`)
      )
      if (!operation) throw new Error(`Unexpected query: ${query}`)
      return Promise.resolve().then(() => handlers[operation](variables))
    })

    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitError(code as number | undefined)
    })
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    onSpy = vi.spyOn(process, 'on')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    process.exitCode = undefined
    fs.rmSync(workingDir, { recursive: true, force: true })
  })

  it('creates a version, runs the CLI step, waits for routing, and prints what went live', async () => {
    await lift(['production', '--force'])

    expect(mocks.cleanStagingDir).toHaveBeenCalledWith(workingDir)
    expect(mocks.copyToStagingDir).toHaveBeenCalledWith(workingDir, true)
    expect(calls('CreateVersion')[0][1]).toEqual({
      config: { type: 'project', environments: { production: {} } },
      environment: 'production',
      sourceYaml: '',
    })
    expect(calls('StartLiftDeployment')[0][1]).toMatchObject({
      versionId: 'ver_1',
      options: { deleteStale: false, force: true },
    })

    expect(calls('ClaimStep')).toHaveLength(1)
    expect(mocks.executeCliTask).toHaveBeenCalledWith(OBJECT_INPUTS, {
      stagingDir: `${workingDir}/.gantry`,
      cwd: workingDir,
      force: true,
      delete: undefined,
    })
    expect(calls('CompleteCliStep')[0][1]).toEqual({
      stepId: 'step_1',
      outputs: { objectUpload: { uploadedFiles: 1, totalSize: 13, success: true } },
      fileResults: [{ path: 'index.html', hash: 'abc', success: true }],
    })

    expect(calls('GetRoutingDeployment')[0][1]).toEqual({ id: 'dep_r' })
    expect(mocks.printHeading).toHaveBeenCalledWith('DNS records')
    expect(mocks.printHeading).toHaveBeenCalledWith('Deployed routes')
    expect(logSpy).toHaveBeenCalledWith('  CNAME  shop.example.com  d1.cloudfront.net')
    expect(logSpy).toHaveBeenCalledWith('\n  Add the records above at your DNS provider.')
    expect(mocks.printError).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
    expect(mocks.removeStagingDir).toHaveBeenCalledWith(workingDir)
    expect(process.listeners('SIGINT')).not.toContain(sigintHandler())
  })

  it('ends by pointing at gantry cleanup when previous routing is still running', async () => {
    handlers.GetCleanupItems = () => ({
      cleanupItems: [
        {
          id: 'e7kq2m',
          kind: 'PREVIOUS_ROUTING',
          description: 'Previous routing for shop.example.com',
          readyToRemove: false,
          hostnames: [
            {
              hostname: 'shop.example.com',
              dnsMoved: false,
              dnsTarget: 'd-4f7a2b9c1e.execute-api.us-east-2.amazonaws.com',
            },
          ],
        },
      ],
    })

    await lift(['production', '--force'])

    const hint = String(logSpy.mock.calls.at(-1)?.[0])
    expect(hint).toContain('Previous routing for shop.example.com')
    expect(hint).toContain('Run "gantry cleanup" once DNS has moved.')
    expect(process.exitCode).toBeUndefined()
  })

  it('still succeeds when the cleanup check fails', async () => {
    handlers.GetCleanupItems = () => {
      throw new Error('network unreachable')
    }

    await lift(['production', '--force'])

    expect(mocks.printError).toHaveBeenCalledWith(
      'Could not check for infrastructure to clean up: network unreachable'
    )
    expect(process.exitCode).toBeUndefined()
  })

  it('runs setup commands, then builds named images in dependency order', async () => {
    mocks.resolveYaml.mockResolvedValue(
      resolved({
        type: 'project',
        environments: { production: {} },
        setup: {
          commands: ['npm ci', 'npm run build'],
          working_dir: 'app',
          use_gitignore: false,
          builds: {
            worker: { dockerfile: 'Dockerfile.worker', depends_on: 'base' },
            base: { dockerfile: 'Dockerfile', docker_target: 'prod', working_dir: 'svc' },
          },
        },
      })
    )

    await lift(['production'])

    expect(mocks.copyToStagingDir).toHaveBeenCalledWith(workingDir, false)
    const commands = mocks.spawn.mock.calls.map((call) => {
      const [command, , options] = call as [string, string[], { cwd: string }]
      return [command, options.cwd]
    })
    expect(commands).toEqual([
      ['npm ci', `${workingDir}/.gantry/app`],
      ['npm run build', `${workingDir}/.gantry/app`],
    ])
    const builds = mocks.runDocker.mock.calls.map(([args, options]) => ({
      tag: (args as string[])[(args as string[]).indexOf('-t') + 1],
      cwd: (options as { cwd: string }).cwd,
    }))
    expect(builds).toEqual([
      { tag: 'p9ue62-shop-base:v3', cwd: `${workingDir}/.gantry/svc` },
      { tag: 'p9ue62-shop-worker:v3', cwd: `${workingDir}/.gantry` },
    ])
  })

  it('stops before building when a setup command fails', async () => {
    mocks.resolveYaml.mockResolvedValue(
      resolved({
        type: 'project',
        environments: { production: {} },
        setup: { commands: 'npm run build', builds: { api: { dockerfile: 'Dockerfile' } } },
      })
    )
    mocks.spawn.mockImplementation((() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough
        stderr: PassThrough
      }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('missing script: build'))
        child.emit('close', 1)
      })
      return child as unknown as ChildProcess
    }) as never)

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith(
      expect.stringContaining('Build command failed with exit code 1')
    )
    expect(mocks.runDocker).not.toHaveBeenCalled()
    expect(calls('StartLiftDeployment')).toHaveLength(0)
    expect(mocks.removeStagingDir).toHaveBeenCalledWith(workingDir)
  })

  it('fails the build when a named build depends on one that does not exist', async () => {
    mocks.resolveYaml.mockResolvedValue(
      resolved({
        type: 'project',
        environments: { production: {} },
        setup: { builds: { api: { dockerfile: 'Dockerfile', depends_on: 'ghost' } } },
      })
    )

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith('Build "api" depends on unknown build "ghost"')
  })

  it('reports a failed CLI task to the API and exits non-zero once the service fails', async () => {
    mocks.executeCliTask.mockRejectedValue(new Error('upload refused'))
    sequence(
      [deployment({ steps: [PENDING_STEP] })],
      [deployment({ steps: [PENDING_STEP] })],
      [deployment({ status: 'FAILED', lastMessage: 'Upload failed' })]
    )

    await lift(['production'])

    expect(calls('FailCliStep')[0][1]).toEqual({ stepId: 'step_1', error: 'upload refused' })
    expect(calls('CancelLiftDeployment')).toHaveLength(0)
    expect(calls('CompleteCliStep')).toHaveLength(0)
    expect(calls('GetRoutingDeployment')).toHaveLength(0)
    expect(mocks.printError).toHaveBeenCalledWith(
      'Deployment failed: 1 of 1 service did not succeed'
    )
    expect(process.exitCode).toBe(1)
  })

  it('leaves a step to the CLI that won the claim and follows the deployment to completion', async () => {
    handlers.ClaimStep = () => ({
      claimStep: { success: false, message: 'Step is already claimed by another CLI instance.' },
    })
    sequence(
      [deployment({ steps: [PENDING_STEP] })],
      [deployment({ steps: [PENDING_STEP] })],
      [deployment({ steps: [{ ...PENDING_STEP, cliStatus: 'CLAIMED' }] })],
      [
        deployment({ status: 'COMPLETE' }),
        { id: 'dep_r', scope: 'project-env', status: 'COMPLETE' },
      ]
    )

    await lift(['production'])

    expect(calls('ClaimStep')).toHaveLength(1)
    expect(mocks.executeCliTask).not.toHaveBeenCalled()
    expect(calls('CancelLiftDeployment')).toHaveLength(0)
    expect(mocks.printError).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it.each([['Step not found.'], [null]])(
    'fails the service when a refused step is still unclaimed on the next poll (message: %s)',
    async (message) => {
      handlers.ClaimStep = () => ({ claimStep: { success: false, message } })
      sequence(
        [deployment({ steps: [PENDING_STEP] })],
        [deployment({ steps: [PENDING_STEP] })],
        [deployment({ steps: [PENDING_STEP] })]
      )

      await lift(['production'])

      expect(calls('ClaimStep')).toHaveLength(1)
      expect(mocks.executeCliTask).not.toHaveBeenCalled()
      expect(calls('CancelLiftDeployment').map((call) => call[1] as unknown)).toEqual([
        { id: 'dep_1' },
      ])
      expect(mocks.printError).toHaveBeenCalledWith(
        'Deployment failed: 1 of 1 service did not succeed'
      )
      expect(process.exitCode).toBe(1)
    }
  )

  it('treats skipped and cancelled services as settled', async () => {
    handlers.StartLiftDeployment = () => ({
      startDeployment: {
        success: true,
        deployment: { id: 'dep_1' },
        deploymentIds: ['dep_1', 'dep_2'],
        versionId: 'ver_1',
      },
    })
    sequence(
      [],
      [
        deployment({ status: 'SKIPPED', lastMessage: 'unchanged' }),
        deployment({ id: 'dep_2', serviceName: '', status: 'CANCELLED' }),
        { id: 'dep_r', scope: 'project-env', status: 'COMPLETE' },
      ]
    )

    await lift(['production'])

    expect(process.exitCode).toBeUndefined()
    expect(calls('GetRoutingDeployment')).toHaveLength(1)
  })

  it('gives up after ten consecutive API failures while polling', async () => {
    let call = 0
    handlers.DeploymentsByVersion = () => {
      call++
      if (call === 1) return { deploymentsByVersion: [deployment()] }
      throw new GantryApiError('Bad gateway', undefined, 502)
    }

    await lift(['production'])

    expect(mocks.printError).toHaveBeenCalledWith(
      'Deployment failed: 1 of 1 service did not succeed'
    )
    expect(calls('DeploymentsByVersion').length).toBe(11)
  })

  it('exits with the routing failure', async () => {
    handlers.GetRoutingDeployment = () => ({
      deployment: { id: 'dep_r', status: 'FAILED', lastMessage: 'certificate pending' },
    })

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith('Routing failed - certificate pending')
  })

  it.each([
    [[], { skipPreDeploy: false, skipPostDeploy: false }],
    [['--skip-pre-deploy'], { skipPreDeploy: true, skipPostDeploy: false }],
    [['--skip-post-deploy'], { skipPreDeploy: false, skipPostDeploy: true }],
    [['--skip-pre-deploy', '--skip-post-deploy'], { skipPreDeploy: true, skipPostDeploy: true }],
  ])('sends the deploy command skips for %j', async (flags, skips) => {
    await lift(['production', ...flags])

    expect(calls('StartLiftDeployment')[0][1]).toMatchObject({
      options: { deleteStale: false, force: false, ...skips },
    })
  })

  it('exits once the version is live with --post-deploy-async, leaving the commands running', async () => {
    handlers.GetRoutingDeployment = () => ({
      deployment: {
        id: 'dep_r',
        status: 'RUNNING',
        lastMessage: 'Running post-deploy commands',
        postDeployState: 'QUEUED',
        steps: [],
      },
    })

    await lift(['production', '--post-deploy-async'])

    expect(calls('GetRoutingDeployment')).toHaveLength(1)
    expect(calls('VersionRouteUrls')).toHaveLength(1)
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('refuses --skip-post-deploy with --post-deploy-async before deploying', async () => {
    await expect(lift(['production', '--skip-post-deploy', '--post-deploy-async'])).rejects.toThrow(
      /cannot be used with/
    )

    expect(calls('CreateVersion')).toHaveLength(0)
  })

  it('exits non-zero when post-deploy commands fail, saying the version is live', async () => {
    handlers.GetRoutingDeployment = () => ({
      deployment: {
        id: 'dep_r',
        status: 'FAILED',
        lastMessage: 'The post-deploy command exited with code 2.',
        steps: [{ id: 'st_9', stepType: 'post-deploy', status: 'FAILED' }],
      },
    })
    handlers.ReleaseOutput = () => ({ releaseOutput: { lines: [], cursor: null } })

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith(
      'Post-deploy commands failed, and the new version is live - The post-deploy command exited with code 2.'
    )
  })

  it('exits non-zero when the routing deployment disappears', async () => {
    handlers.GetRoutingDeployment = () => ({ deployment: null })

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith('Routing deployment dep_r not found.')
    expect(calls('VersionRouteUrls')).toHaveLength(0)
  })

  it('waits for cleanup when asked to', async () => {
    sequence(
      [deployment({ steps: [PENDING_STEP] })],
      [deployment({ steps: [PENDING_STEP] })],
      [
        deployment({ status: 'COMPLETE' }),
        { id: 'dep_r', scope: 'project-env', status: 'COMPLETE' },
        { id: 'dep_t', serviceName: 'old-web', deploymentType: 'teardown', status: 'running' },
      ],
      [
        deployment({ status: 'COMPLETE' }),
        { id: 'dep_r', scope: 'project-env', status: 'COMPLETE' },
        { id: 'dep_t', serviceName: 'old-web', deploymentType: 'teardown', status: 'running' },
      ],
      [
        deployment({ status: 'COMPLETE' }),
        { id: 'dep_r', scope: 'project-env', status: 'COMPLETE' },
        { id: 'dep_t', serviceName: 'old-web', deploymentType: 'teardown', status: 'COMPLETE' },
      ]
    )

    await lift(['production', '--wait-for-cleanup'])

    expect(process.exitCode).toBeUndefined()
    expect(mocks.removeStagingDir).toHaveBeenCalled()
  })

  it('exits with the API message when the version cannot be created', async () => {
    handlers.CreateVersion = () => ({
      createVersion: { success: false, message: 'Plan limit reached.' },
    })

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith('Plan limit reached.')
    expect(calls('StartLiftDeployment')).toHaveLength(0)
    expect(mocks.removeStagingDir).toHaveBeenCalledWith(workingDir)
    expect(process.listeners('SIGINT')).not.toContain(sigintHandler())
  })

  it('exits when the deployment cannot be started', async () => {
    handlers.StartLiftDeployment = () => ({ startDeployment: { success: false } })

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith('Failed to start deployment')
  })

  describe('a build that already exists', () => {
    const snapshot = JSON.stringify({ type: 'project', id: 'proj_1', environments: {} })

    beforeEach(() => {
      handlers.LiftBuild = () => ({
        liftBuild: { success: true, versionId: 'ver_9', versionNumber: 12, yamlSnapshot: snapshot },
      })
      handlers.StartVersionDeployment = () => ({
        startDeployment: { success: true, deploymentIds: ['dep_1'], versionId: 'ver_9' },
      })
    })

    it.each([
      [['--from', 'staging'], { from: 'staging' }],
      [['--from', 'production'], { from: 'production' }],
      [['--build', 'v12'], { buildNumber: 12 }],
      [['--build', '12'], { buildNumber: 12 }],
    ])('lifts %j without building or reading the local config', async (flags, source) => {
      await lift(['production', ...flags])

      expect(calls('LiftBuild')[0]?.[1]).toEqual({
        input: { projectId: 'proj_1', environment: 'production', ...source },
      })
      expect(calls('StartVersionDeployment')[0]?.[1]).toMatchObject({
        environment: 'production',
        versionId: 'ver_9',
        config: JSON.parse(snapshot) as unknown,
      })
      expect(mocks.resolveYaml).not.toHaveBeenCalled()
      expect(calls('CreateVersion')).toHaveLength(0)
      expect(mocks.printError).not.toHaveBeenCalled()
    })

    it('exits with the API message when the build cannot be lifted', async () => {
      handlers.LiftBuild = () => ({
        liftBuild: { success: false, message: 'staging has no live version to lift.' },
      })

      await expect(lift(['production', '--from', 'staging'])).rejects.toThrow(ExitError)

      expect(mocks.printError).toHaveBeenCalledWith('staging has no live version to lift.')
      expect(calls('StartVersionDeployment')).toHaveLength(0)
    })

    describe('when the build env differs', () => {
      const commit = '9f2c1ab4e0d7c3b2a1f0e9d8c7b6a5f4e3d2c1b0'

      beforeEach(() => {
        handlers.LiftBuild = () => ({
          liftBuild: {
            success: false,
            message:
              'v12 is not a valid source for production: its build env differs for web (NEXT_PUBLIC_POSTHOG_KEY).',
            rebuild: {
              sourceVersionId: 'ver_812',
              gitRef: commit,
              changes: [{ service: 'web', variables: ['NEXT_PUBLIC_POSTHOG_KEY'] }],
            },
          },
        })
        mocks.headCommit.mockReturnValue(commit)
        mocks.rebuildRefusal.mockReturnValue(null)
      })

      it('builds the commit again for the target and records it as promoted', async () => {
        const sourceYaml = 'type: project\nid: proj_1\nblueprint: "@acme/web:1"\n'
        mocks.resolveYaml.mockResolvedValue({
          ...resolved({ type: 'project', environments: { production: {} } }),
          sourceYaml,
        })

        await lift(['production', '--from', 'staging'])

        expect(mocks.rebuildRefusal).toHaveBeenCalledWith(workingDir, commit)
        expect(mocks.resolveYaml).toHaveBeenCalledWith(
          expect.objectContaining({ environment: 'production' })
        )
        expect(calls('CreateVersion')[0]?.[1]).toMatchObject({
          environment: 'production',
          gitRef: commit,
          promotedFrom: 'ver_812',
          sourceYaml,
        })
        expect(mocks.printError).not.toHaveBeenCalled()
      })

      it('refuses to rebuild from a checkout that is not the build commit', async () => {
        mocks.rebuildRefusal.mockReturnValue(
          'The working tree has changes. Commit or remove them to build the commit again.'
        )

        await expect(lift(['production', '--from', 'staging'])).rejects.toThrow(ExitError)

        expect(mocks.printError).toHaveBeenCalledWith(
          'The working tree has changes. Commit or remove them to build the commit again.'
        )
        expect(calls('CreateVersion')).toHaveLength(0)
      })
    })

    it.each([
      [['--from', 'staging', '--build', '12'], '--from and --build cannot be used together.'],
      [['--build', 'latest'], '--build must be a build number, such as 12 or v12.'],
      [['--build', 'v0'], '--build must be a build number, such as 12 or v12.'],
      [['--from', 'staging', '--force'], '--force cannot be used with --from.'],
      [
        ['--build', '12', '--file', 'other.yml', '--var', 'php=8.4'],
        '--file, --var cannot be used with --build.',
      ],
    ])('refuses %j before calling the API', async (flags, message) => {
      await expect(lift(['production', ...flags])).rejects.toThrow(ExitError)

      expect(mocks.printError).toHaveBeenCalledWith(message)
      expect(mocks.graphqlRequest).not.toHaveBeenCalled()
    })
  })

  it('cancels every deployment on the first Ctrl+C and exits 130 on the second', async () => {
    let sigint: (() => void) | undefined
    handlers.ClaimStep = () => {
      sigint = sigintHandler()
      sigint()
      return { claimStep: { success: false } }
    }

    await lift(['production'])

    expect(calls('CancelLiftDeployment')[0][1]).toEqual({ id: 'dep_1' })
    expect(exitSpy).not.toHaveBeenCalled()

    exitSpy.mockImplementation(() => undefined as never)
    sigint?.()
    await Promise.resolve()
    expect(exitSpy).toHaveBeenCalledWith(130)
  })

  it('prints resolution errors with hints and exits before touching the project', async () => {
    mocks.resolveYaml.mockResolvedValue({
      ok: false,
      errors: [
        { code: 'X', message: 'Unknown variable.', path: 'vars.x', suggestion: 'Declare it.' },
      ],
    })

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith('Unknown variable. (at vars.x)')
    expect(stderrSpy).toHaveBeenCalledWith('  hint: Declare it.\n')
    expect(mocks.cleanStagingDir).not.toHaveBeenCalled()
  })

  it('suggests the declared spelling of a mis-cased environment', async () => {
    mocks.resolveYaml.mockResolvedValue(
      resolved({ type: 'project', environments: { Production: {} } })
    )

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith(
      "Environment 'production' not found. Did you mean 'Production'?"
    )
  })

  it('lists the available environments for an unknown one', async () => {
    await expect(lift(['qa'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith(
      "Environment 'qa' not found in gantry.yml. Available: production"
    )
  })

  it('exits when there is no gantry.yml', async () => {
    fs.rmSync(path.join(workingDir, 'gantry.yml'))

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith(
      `No gantry.yml or gantry.yaml found in ${workingDir}`
    )
    expect(mocks.resolveYaml).not.toHaveBeenCalled()
  })

  it('rejects a malformed --var before resolving', async () => {
    await expect(lift(['production', '--var', 'novalue'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith('Invalid --var "novalue". Expected key=value.')
    expect(mocks.resolveYaml).not.toHaveBeenCalled()
  })

  it('reads the config from --file', async () => {
    fs.writeFileSync(path.join(workingDir, 'alt.yml'), 'type: project\n')

    await lift(['production', '--file', 'alt.yml', '--var', 'domain=x.com'])

    expect(mocks.resolveYaml).toHaveBeenCalledWith({
      yamlPath: path.join(workingDir, 'alt.yml'),
      environment: 'production',
      cliVariables: { domain: 'x.com' },
    })
  })

  function failingChild(emit: (child: EventEmitter & { stderr: PassThrough }) => void) {
    return (() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough
        stderr: PassThrough
      }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      queueMicrotask(() => {
        emit(child)
      })
      return child as unknown as ChildProcess
    }) as never
  }

  function withSetup(setup: Record<string, unknown>) {
    mocks.resolveYaml.mockResolvedValue(
      resolved({ type: 'project', environments: { production: {} }, setup })
    )
  }

  function byVersionScript(...responses: (unknown[] | Error | (() => unknown[]))[]) {
    handlers.DeploymentsByVersion = () => {
      const next = responses.length > 1 ? responses.shift() : responses[0]
      if (next instanceof Error) throw next
      return { deploymentsByVersion: typeof next === 'function' ? next() : next }
    }
  }

  const ROUTING_PENDING = { id: 'dep_r', scope: 'project-env', status: 'RUNNING' }

  const LOCAL_BUILD_INPUTS: LocalBuildInputs = {
    __typename: 'LocalBuildCliInputs',
    stepId: 'step_local-build',
    serviceName: 'web',
    versionTag: 'v3',
    projectId: 'p9ue62',
    projectSlug: 'shop',
    buildCommands: ['npm run build'],
    dockerfile: null,
    workingDir: null,
    dockerTarget: null,
    namedBuildName: null,
    architecture: null,
    buildArgs: null,
    buildEnv: null,
    buildSecrets: null,
  }

  const CONTAINER_PUSH_INPUTS: ContainerPushInputs = {
    __typename: 'ContainerPushCliInputs',
    stepId: 'step_container-push',
    imageUri: '123.dkr.ecr.us-east-1.amazonaws.com/web:v3',
    localImageTag: 'p9ue62-shop-web:v3',
    registryEndpoint: 'https://123.dkr.ecr.us-east-1.amazonaws.com',
    registryUsername: 'AWS',
    registryPassword: 'dG9rZW4=',
    source: null,
  }

  const ARTIFACT_UPLOAD_INPUTS: ArtifactUploadInputs = {
    __typename: 'ArtifactUploadCliInputs',
    stepId: 'step_artifact-upload',
    bucketName: 'artifacts',
    provider: 'aws',
    objectKey: 'web/v3.zip',
    region: 'us-east-1',
    maxArtifactBytes: 52428800,
    aws: { accessKeyId: 'AKIA', secretAccessKey: 'secret', sessionToken: 'token' },
    packageSourcePath: 'dist',
    excludePatterns: null,
    source: null,
  }

  it.each<[string, CliInputs]>([
    ['local-build', LOCAL_BUILD_INPUTS],
    ['object-upload', { ...OBJECT_INPUTS, stepId: 'step_object-upload' }],
    ['container-push', CONTAINER_PUSH_INPUTS],
    ['artifact-upload', ARTIFACT_UPLOAD_INPUTS],
  ])('reports a failed %s step to the API without leaking secrets', async (cliTask, cliInputs) => {
    const step = { ...PENDING_STEP, id: `step_${cliTask}`, cliTask, cliInputs }
    handlers.ClaimStep = () => ({ claimStep: { success: true, step } })
    mocks.executeCliTask.mockRejectedValue(
      new Error(`${cliTask} failed: {"password":"hunter2"} using gpat_live7Qk2ZxYwv9`)
    )
    sequence(
      [],
      [deployment({ steps: [step] })],
      [deployment({ status: 'FAILED', lastMessage: `${cliTask} step failed` })]
    )

    await lift(['production'])

    expect(mocks.executeCliTask.mock.calls[0]?.[0]).toEqual(cliInputs)
    const failure = calls('FailCliStep')[0][1] as { stepId: string; error: string }
    expect(failure.stepId).toBe(`step_${cliTask}`)
    expect(failure.error).toContain(`${cliTask} failed:`)
    expect(failure.error).not.toContain('hunter2')
    expect(failure.error).not.toContain('gpat_live7Qk2ZxYwv9')
    expect(failure.error).toContain('[redacted]')
    expect(calls('CompleteCliStep')).toHaveLength(0)
    expect(mocks.printError).toHaveBeenCalledWith(
      'Deployment failed: 1 of 1 service did not succeed'
    )
    expect(process.exitCode).toBe(1)
  })

  it('fails a claimed step that has no CLI inputs', async () => {
    handlers.ClaimStep = () => ({
      claimStep: { success: true, step: { ...PENDING_STEP, cliInputs: null } },
    })

    await lift(['production'])

    expect(mocks.executeCliTask).not.toHaveBeenCalled()
    expect(calls('CompleteCliStep')).toHaveLength(0)
    expect(calls('FailCliStep')[0][1]).toEqual({
      stepId: 'step_1',
      error: 'Claimed step is missing its CLI inputs',
    })
  })

  it('reports a generic error when a task rejects with a non-Error', async () => {
    mocks.executeCliTask.mockRejectedValue('exit status 2')

    await lift(['production'])

    expect(calls('FailCliStep')[0][1]).toEqual({ stepId: 'step_1', error: 'Unknown error' })
  })

  it('completes a manifest step whose task returns no file results', async () => {
    const step = {
      ...PENDING_STEP,
      status: 'MANIFEST_REQUIRED',
      cliTask: 'container-push',
      cliInputs: CONTAINER_PUSH_INPUTS,
    }
    const containerPushResult: TaskResult = {
      outputs: {
        containerPush: {
          imageUri: CONTAINER_PUSH_INPUTS.imageUri,
          localImageTag: 'p9ue62-shop-web:v3',
          success: true,
        },
      },
    }
    handlers.ClaimStep = () => ({ claimStep: { success: true, step } })
    mocks.executeCliTask.mockResolvedValue(containerPushResult)
    sequence(
      [],
      [deployment({ steps: [step] })],
      [deployment({ status: 'COMPLETE' }), ROUTING_PENDING]
    )

    await lift(['production', '--delete'])

    expect(mocks.executeCliTask).toHaveBeenCalledWith(CONTAINER_PUSH_INPUTS, {
      stagingDir: `${workingDir}/.gantry`,
      cwd: workingDir,
      force: undefined,
      delete: true,
    })
    expect(calls('CompleteCliStep')[0][1]).toEqual({
      stepId: 'step_1',
      outputs: containerPushResult.outputs,
      fileResults: null,
    })
    expect(calls('StartLiftDeployment')[0][1]).toMatchObject({
      options: { deleteStale: true, force: false },
    })
  })

  it('does not time out a service after a CLI step that ran longer than five minutes', async () => {
    mocks.executeCliTask.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(
            () => {
              resolve({
                outputs: { objectUpload: { uploadedFiles: 4000, totalSize: 4000, success: true } },
                fileResults: [],
              })
            },
            6 * 60 * 1000
          )
        })
    )
    sequence(
      [],
      [deployment({ steps: [PENDING_STEP] })],
      [deployment({ status: 'RUNNING', lastMessage: 'Uploading' })],
      [deployment({ status: 'COMPLETE' }), ROUTING_PENDING]
    )

    await lift(['production'])

    expect(calls('CompleteCliStep')).toHaveLength(1)
    expect(mocks.printError).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  const STILL_CLAIMED = [deployment({ steps: [{ ...PENDING_STEP, cliStatus: 'CLAIMED' }] })]

  it('fails the service with the task error and cancels the deployment when the step failure cannot be recorded', async () => {
    mocks.executeCliTask.mockRejectedValue(new Error('docker push denied: unauthorized'))
    handlers.FailCliStep = () => {
      throw new GantryApiError('Gantry API is temporarily unavailable. (HTTP 503)', undefined, 503)
    }
    sequence([], [deployment({ steps: [PENDING_STEP] })], STILL_CLAIMED)

    await lift(['production'])

    expect(calls('FailCliStep')[0][1]).toEqual({
      stepId: 'step_1',
      error: 'docker push denied: unauthorized',
    })
    expect(calls('CancelLiftDeployment')[0][1]).toEqual({ id: 'dep_1' })
    expect(mocks.printError).toHaveBeenCalledWith(
      'Deployment failed: 1 of 1 service did not succeed'
    )
    expect(process.exitCode).toBe(1)
  })

  it.each([
    [
      'is rejected',
      () => ({ failCliStep: { success: false, message: 'Step is not claimed by a CLI.' } }),
    ],
    [
      'fails',
      () => {
        throw new Error('fetch failed')
      },
    ],
  ])(
    'cancels the deployment when a claim request fails and the step failure %s',
    async (_case, failCliStep) => {
      handlers.ClaimStep = () => {
        throw new GantryApiError(
          'Gantry API encountered an internal error. (HTTP 500)',
          undefined,
          500
        )
      }
      handlers.FailCliStep = failCliStep
      sequence([], [deployment({ steps: [PENDING_STEP] })], STILL_CLAIMED)

      await lift(['production'])

      expect(calls('FailCliStep')[0][1]).toEqual({
        stepId: 'step_1',
        error: 'The CLI could not claim the step.',
      })
      expect(calls('CancelLiftDeployment')[0][1]).toEqual({ id: 'dep_1' })
      expect(mocks.executeCliTask).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(1)
    }
  )

  it('times out a service after five minutes on a claimed step this CLI is not running', async () => {
    let failedAt = 0
    handlers.FailCliStep = () => {
      failedAt = Date.now()
      return { failCliStep: { success: true } }
    }
    const start = Date.now()
    sequence([], STILL_CLAIMED)

    await lift(['production'])

    expect(mocks.executeCliTask).not.toHaveBeenCalled()
    expect(calls('FailCliStep').map((call) => call[1] as unknown)).toEqual([
      { stepId: 'step_1', error: 'The CLI stopped waiting for the step to finish.' },
    ])
    expect(failedAt - start).toBeGreaterThanOrEqual(5 * 60 * 1000)
    expect(failedAt - start).toBeLessThan(6 * 60 * 1000)
    expect(calls('CancelLiftDeployment')).toHaveLength(0)
    expect(mocks.printError).toHaveBeenCalledWith(
      'Deployment failed: 1 of 1 service did not succeed'
    )
    expect(process.exitCode).toBe(1)
  })

  it('does not time out a server step that runs unchanged for longer than five minutes', async () => {
    const start = Date.now()
    byVersionScript(() =>
      Date.now() - start < 8 * 60 * 1000
        ? [
            deployment({
              lastMessage: 'Creating database',
              steps: [
                { ...PENDING_STEP, status: 'PROCESSING', executor: 'WORKER', cliStatus: null },
              ],
            }),
          ]
        : [deployment({ status: 'COMPLETE' }), ROUTING_PENDING]
    )

    await lift(['production'])

    expect(calls('FailCliStep')).toHaveLength(0)
    expect(calls('CancelLiftDeployment')).toHaveLength(0)
    expect(mocks.printError).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it('fails the step when the API does not accept its result', async () => {
    handlers.CompleteCliStep = () => ({
      completeCliStep: { success: false, message: 'The step outputs are invalid.' },
    })
    sequence(
      [],
      [deployment({ steps: [PENDING_STEP] })],
      [deployment({ status: 'FAILED', lastMessage: 'There was an error while uploading.' })]
    )

    await lift(['production'])

    expect(calls('FailCliStep')[0][1]).toEqual({
      stepId: 'step_1',
      error: 'The step outputs are invalid.',
    })
    expect(process.exitCode).toBe(1)
  })

  function twoServices() {
    handlers.StartLiftDeployment = () => ({
      startDeployment: {
        success: true,
        deployment: { id: 'dep_1', projectName: 'Shop' },
        deploymentIds: ['dep_1', 'dep_2'],
        versionId: 'ver_1',
      },
    })
    handlers.ClaimStep = ({ stepId }) => ({
      claimStep: {
        success: true,
        step: { ...PENDING_STEP, id: stepId, cliInputs: { ...OBJECT_INPUTS, stepId } },
      },
    })
  }

  it("runs a second service's step while the first service's step is still running", async () => {
    twoServices()
    const completedAt = new Map<string, number>()
    handlers.CompleteCliStep = ({ stepId }) => {
      completedAt.set(stepId as string, Date.now())
      return { completeCliStep: { success: true } }
    }
    mocks.executeCliTask.mockImplementation((inputs: ObjectUploadInputs) =>
      inputs.stepId === 'step_web'
        ? new Promise((resolve) =>
            setTimeout(
              () => {
                resolve(OBJECT_RESULT)
              },
              3 * 60 * 1000
            )
          )
        : Promise.resolve(OBJECT_RESULT)
    )
    const start = Date.now()
    byVersionScript(() => [
      completedAt.has('step_web')
        ? deployment({ status: 'COMPLETE' })
        : deployment({ steps: [{ ...PENDING_STEP, id: 'step_web' }] }),
      completedAt.has('step_worker')
        ? deployment({ id: 'dep_2', serviceName: 'worker', status: 'COMPLETE' })
        : deployment({
            id: 'dep_2',
            serviceName: 'worker',
            steps: [{ ...PENDING_STEP, id: 'step_worker' }],
          }),
      ROUTING_PENDING,
    ])

    await lift(['production'])

    expect(calls('ClaimStep').map((call) => call[1] as unknown)).toEqual([
      { stepId: 'step_web' },
      { stepId: 'step_worker' },
    ])
    expect(completedAt.get('step_worker')).toBeLessThan(start + 60 * 1000)
    expect(completedAt.get('step_web')).toBeGreaterThanOrEqual(start + 3 * 60 * 1000)
    expect(mocks.printError).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it('reports a service that failed while another service is still running its step', async () => {
    twoServices()
    let webDone = false
    mocks.executeCliTask.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () => {
              webDone = true
              resolve(OBJECT_RESULT)
            },
            3 * 60 * 1000
          )
        )
    )
    let workerSettledWhileWebRan = false
    byVersionScript(() => {
      if (calls('ClaimStep').length > 0 && !webDone) workerSettledWhileWebRan = true
      return [
        webDone
          ? deployment({ status: 'COMPLETE' })
          : deployment({ steps: [{ ...PENDING_STEP, id: 'step_web' }] }),
        deployment({ id: 'dep_2', serviceName: 'worker', status: 'FAILED', lastMessage: 'OOM' }),
      ]
    })

    await lift(['production'])

    expect(workerSettledWhileWebRan).toBe(true)
    expect(calls('ClaimStep')).toHaveLength(1)
    expect(mocks.printError).toHaveBeenCalledWith(
      'Deployment failed: 1 of 2 services did not succeed'
    )
  })

  it('reports a setup command that cannot start', async () => {
    withSetup({ commands: 'npm run build' })
    mocks.spawn.mockImplementation(
      failingChild((child) => child.emit('error', new Error('spawn /bin/sh ENOENT')))
    )

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith(
      `Build command failed to start: spawn /bin/sh ENOENT\nCommand: npm run build\nDirectory: ${workingDir}/.gantry`
    )
  })

  it('omits the output section when a failing setup command printed nothing', async () => {
    withSetup({ commands: ['make'] })
    mocks.spawn.mockImplementation(failingChild((child) => child.emit('close', 127)))

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith(
      `Build command failed with exit code 127\nCommand: make\nDirectory: ${workingDir}/.gantry`
    )
  })

  it('builds each named image for the architecture in the deployment plan', async () => {
    mocks.resolveYaml.mockResolvedValue(
      resolved(
        {
          type: 'project',
          environments: { production: {} },
          setup: { builds: { api: { dockerfile: 'Dockerfile' } } },
        },
        'x86_64'
      )
    )

    await lift(['production'])

    const args = mocks.runDocker.mock.calls[0]?.[0] as string[]
    expect(args[args.indexOf('--platform') + 1]).toBe('linux/amd64')
  })

  it('fails the build when the deployment plan has no architecture for it', async () => {
    const result = resolved({
      type: 'project',
      environments: { production: {} },
      setup: { builds: { api: { dockerfile: 'Dockerfile' } } },
    })
    if (!result.ok) throw new Error('expected a resolved config')
    mocks.resolveYaml.mockResolvedValue({ ...result, plan: { ...result.plan, builds: [] } })

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.runDocker).not.toHaveBeenCalled()
    expect(calls('StartLiftDeployment')).toHaveLength(0)
  })

  it('tags images with the created version and passes build args through', async () => {
    withSetup({ builds: { api: { dockerfile: 'Dockerfile', args: { NODE_ENV: 'production' } } } })

    await lift(['production'])

    const args = mocks.runDocker.mock.calls[0]?.[0] as string[]
    expect(args[args.indexOf('-t') + 1]).toBe('p9ue62-shop-api:v3')
    expect(args).toContain('NODE_ENV=production')
  })

  describe('with build secrets', () => {
    const SECRET = 'ghp_R8x2kQ7vN4mZ1pL9wT3c'
    const SECRETS = {
      github_token: { env: 'GITHUB_TOKEN' },
      sentry_auth: { env: 'SENTRY_AUTH_TOKEN' },
    }

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('passes the secret references to Docker and the values only to redaction', async () => {
      vi.stubEnv('GITHUB_TOKEN', SECRET)
      vi.stubEnv('SENTRY_AUTH_TOKEN', 'sntrys_eyJpYXQiOjE3')
      withSetup({ builds: { web: { dockerfile: 'Dockerfile', secrets: SECRETS } } })

      await lift(['production'])

      const [args, options] = mocks.runDocker.mock.calls[0] as [string[], unknown]
      expect(args.slice(-5)).toEqual([
        '--secret',
        'id=github_token,env=GITHUB_TOKEN',
        '--secret',
        'id=sentry_auth,env=SENTRY_AUTH_TOKEN',
        '.',
      ])
      expect(options).toEqual({
        cwd: `${workingDir}/.gantry`,
        secretValues: [SECRET, 'sntrys_eyJpYXQiOjE3'],
        env: {},
      })
      expect(mocks.printWarning).not.toHaveBeenCalled()
      expect(calls('BuildSecretAccess')).toEqual([])
    })

    it('sends the secret references and never a value to the API', async () => {
      vi.stubEnv('GITHUB_TOKEN', SECRET)
      vi.stubEnv('SENTRY_AUTH_TOKEN', SECRET)
      withSetup({ builds: { web: { dockerfile: 'Dockerfile', secrets: SECRETS } } })

      await lift(['production'])

      expect(calls('CreateVersion')[0][1]).toMatchObject({
        config: { setup: { builds: { web: { secrets: SECRETS } } } },
      })
      expect(calls('StartLiftDeployment')[0][1]).toMatchObject({
        config: { setup: { builds: { web: { secrets: SECRETS } } } },
      })
      expect(mocks.graphqlRequest.mock.calls.length).toBeGreaterThan(2)
      for (const [query, variables] of mocks.graphqlRequest.mock.calls) {
        expect(JSON.stringify([query, variables])).not.toContain(SECRET)
      }
      expect(JSON.stringify(mocks.runDocker.mock.calls[0][0])).not.toContain(SECRET)
    })

    it.each([
      ['unset', undefined],
      ['empty', ''],
    ])('warns and still builds when a variable is %s', async (_state, value) => {
      vi.stubEnv('GITHUB_TOKEN', value)
      vi.stubEnv('SENTRY_AUTH_TOKEN', SECRET)
      withSetup({ builds: { web: { dockerfile: 'Dockerfile', secrets: SECRETS } } })

      await lift(['production'])

      expect(mocks.printWarning.mock.calls).toEqual([
        ['Build "web": GITHUB_TOKEN is not set, so build secret "github_token" is empty.'],
      ])
      expect(mocks.runDocker).toHaveBeenCalledTimes(1)
      expect(mocks.runDocker.mock.calls[0][1]).toEqual({
        cwd: `${workingDir}/.gantry`,
        secretValues: [SECRET],
        env: {},
      })
      expect(calls('StartLiftDeployment')).toHaveLength(1)
      expect(process.exitCode).toBeUndefined()
    })

    describe('from the secret store and in plain text', () => {
      const STORE_SECRET = 'cms_live_7Hq2Zp4Vx9Lm3Rt8'
      const STORE_SECRETS = {
        github_token: { ref: 'mindsize-ci:GITHUB_TOKEN' },
        sentry_dsn: { insecure: 'https://k3y@o12.ingest.sentry.io/41' },
      }

      beforeEach(() => {
        handlers.BuildSecretAccess = () => ({
          buildSecretAccess: {
            provider: 'aws',
            aws: {
              credentials: {
                accessKeyId: 'ASIAEXAMPLEKEY',
                secretAccessKey: 'session-secret',
                sessionToken: 'session-token',
              },
              secrets: [
                {
                  name: 'mindsize-ci',
                  region: 'us-east-1',
                  secretArn:
                    'arn:aws:secretsmanager:us-east-1:123456789012:secret:mindsize-ci-Ab12',
                },
              ],
            },
          },
        })
        mocks.readAwsSecretDocuments.mockResolvedValue(
          new Map([['mindsize-ci', { GITHUB_TOKEN: STORE_SECRET }]])
        )
      })

      it('reads the store once for the created version and hands the values to docker only', async () => {
        withSetup({ builds: { web: { dockerfile: 'Dockerfile', secrets: STORE_SECRETS } } })

        await lift(['production'])

        expect(calls('BuildSecretAccess')).toHaveLength(1)
        expect(calls('BuildSecretAccess')[0][1]).toEqual({ versionId: 'ver_1' })
        const [args, options] = mocks.runDocker.mock.calls[0] as [string[], unknown]
        expect(args.slice(-5)).toEqual([
          '--secret',
          'id=github_token,env=GANTRY_BUILD_SECRET_0',
          '--secret',
          'id=sentry_dsn,env=GANTRY_BUILD_SECRET_1',
          '.',
        ])
        expect(options).toEqual({
          cwd: `${workingDir}/.gantry`,
          secretValues: [STORE_SECRET, 'https://k3y@o12.ingest.sentry.io/41'],
          env: {
            GANTRY_BUILD_SECRET_0: STORE_SECRET,
            GANTRY_BUILD_SECRET_1: 'https://k3y@o12.ingest.sentry.io/41',
          },
        })
        for (const [query, variables] of mocks.graphqlRequest.mock.calls) {
          expect(JSON.stringify([query, variables])).not.toContain(STORE_SECRET)
        }
        expect(JSON.stringify(args)).not.toContain(STORE_SECRET)
      })

      it('hands the store to the service build steps', async () => {
        mocks.resolveYaml.mockResolvedValue(
          resolved({
            type: 'project',
            services: {
              site: {
                build: {
                  commands: 'npm run build',
                  secrets: { CMS_API_KEY: { ref: 'mindsize-ci:GITHUB_TOKEN' } },
                },
              },
            },
            environments: { production: {} },
          })
        )
        const step = {
          ...PENDING_STEP,
          id: 'step_local-build',
          cliTask: 'local-build',
          cliInputs: LOCAL_BUILD_INPUTS,
        }
        handlers.ClaimStep = () => ({ claimStep: { success: true, step } })
        sequence(
          [],
          [deployment({ steps: [step] })],
          [deployment({ status: 'COMPLETE' }), ROUTING_PENDING]
        )
        mocks.executeCliTask.mockResolvedValue({
          outputs: { localBuild: { serviceName: 'web', success: true } },
        })

        await lift(['production'])

        expect(mocks.executeCliTask.mock.calls[0]?.[1]).toMatchObject({
          secretStore: new Map([['mindsize-ci', { GITHUB_TOKEN: STORE_SECRET }]]),
        })
      })

      it('stops before any build when the store cannot be read', async () => {
        mocks.readAwsSecretDocuments.mockRejectedValue(
          new Error('There was an error while reading secret mindsize-ci.')
        )
        withSetup({ builds: { web: { dockerfile: 'Dockerfile', secrets: STORE_SECRETS } } })

        await lift(['production']).catch(() => undefined)

        expect(mocks.runDocker).not.toHaveBeenCalled()
        expect(calls('StartLiftDeployment')).toEqual([])
      })

      it('stops before any build when a read secret lacks a referenced key', async () => {
        mocks.readAwsSecretDocuments.mockResolvedValue(
          new Map([['mindsize-ci', { NPM_TOKEN: STORE_SECRET }]])
        )
        withSetup({ builds: { web: { dockerfile: 'Dockerfile', secrets: STORE_SECRETS } } })

        await lift(['production']).catch(() => undefined)

        expect(mocks.printError).toHaveBeenCalledWith(
          expect.stringContaining('Build secret github_token: mindsize-ci has no key GITHUB_TOKEN.')
        )
        expect(mocks.runDocker).not.toHaveBeenCalled()
        expect(calls('StartLiftDeployment')).toEqual([])
      })

      it('warns about an unset variable on a service build', async () => {
        vi.stubEnv('NPM_TOKEN', undefined)
        mocks.resolveYaml.mockResolvedValue(
          resolved({
            type: 'project',
            services: {
              site: {
                build: { commands: 'npm ci', secrets: { NPM_TOKEN: { env: 'CI_NPM_TOKEN' } } },
              },
            },
            environments: {
              production: {
                services: {
                  site: { build: { secrets: { NPM_TOKEN: { env: 'NPM_TOKEN' } } } },
                },
              },
            },
          })
        )

        await lift(['production'])

        expect(mocks.printWarning.mock.calls).toEqual([
          ['Service "site": NPM_TOKEN is not set, so build secret "NPM_TOKEN" is empty.'],
        ])
      })
    })
  })

  it('tags the image with the version id on a preview, whose builds have no number', async () => {
    withSetup({ builds: { api: { dockerfile: 'Dockerfile' } } })
    handlers.CreateVersion = () => ({
      createVersion: {
        success: true,
        versionId: 'kq3v9a',
        message: null,
        versionNumber: null,
        projectId: 'p9ue62',
        projectSlug: 'shop',
      },
    })

    await lift(['production'])

    const args = mocks.runDocker.mock.calls[0]?.[0] as string[]
    expect(args[args.indexOf('-t') + 1]).toBe('p9ue62-shop-api:kq3v9a')
  })

  it.each([
    { versionNumber: 3, projectId: null, projectSlug: 'shop' },
    { versionNumber: 3, projectId: 'p9ue62', projectSlug: null },
  ])(
    'fails without building an image when the version omits project details (%j)',
    async (details) => {
      withSetup({ builds: { api: { dockerfile: 'Dockerfile' } } })
      handlers.CreateVersion = () => ({
        createVersion: { success: true, versionId: 'ver_1', message: null, ...details },
      })

      await expect(lift(['production'])).rejects.toThrow(ExitError)

      expect(mocks.printError).toHaveBeenCalledWith('Failed to create version')
      expect(mocks.runDocker).not.toHaveBeenCalled()
      expect(calls('StartLiftDeployment')).toHaveLength(0)
    }
  )

  it('skips targets, routing and cleanup when the deployment has no version', async () => {
    handlers.StartLiftDeployment = () => ({
      startDeployment: { success: true, deployment: { id: 'dep_1' } },
    })

    await lift(['production'])

    expect(calls('DeploymentsByVersion')).toHaveLength(0)
    expect(calls('GetRoutingDeployment')).toHaveLength(0)
    expect(mocks.printError).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it('shows deployment ids until the first poll when names cannot be loaded', async () => {
    byVersionScript(
      new Error('ECONNRESET'),
      [
        deployment({
          status: 'RUNNING',
          steps: [{ ...PENDING_STEP, status: 'COMPLETE', cliStatus: 'COMPLETE' }],
        }),
      ],
      [
        deployment({
          status: 'RUNNING',
          steps: [{ ...PENDING_STEP, phase: 'SETUP', status: 'QUEUED', executor: 'WORKER' }],
        }),
      ],
      [deployment({ status: 'COMPLETE' }), ROUTING_PENDING]
    )

    await lift(['production'])

    expect(mocks.printError).not.toHaveBeenCalled()
    expect(calls('GetRoutingDeployment')).toHaveLength(1)
  })

  it('gives up after ten consecutive network errors without an HTTP status', async () => {
    byVersionScript([], new Error('fetch failed'))

    await lift(['production'])

    expect(calls('DeploymentsByVersion')).toHaveLength(11)
    expect(mocks.printError).toHaveBeenCalledWith(
      'Deployment failed: 1 of 1 service did not succeed'
    )
  })

  it('skips routing and reports every failed service', async () => {
    handlers.StartLiftDeployment = () => ({
      startDeployment: {
        success: true,
        deployment: { id: 'dep_1', projectName: 'Shop' },
        deploymentIds: ['dep_1', 'dep_2'],
        versionId: 'ver_1',
      },
    })
    sequence(
      [
        deployment(),
        deployment({ id: 'dep_2', serviceName: 'worker' }),
        ROUTING_PENDING,
        { id: 'dep_t', serviceName: 'old', deploymentType: 'teardown', status: 'PENDING' },
      ],
      [
        deployment({ status: 'FAILED' }),
        deployment({ id: 'dep_2', serviceName: 'worker', status: 'FAILED', lastMessage: 'OOM' }),
      ]
    )

    await lift(['production'])

    expect(calls('GetRoutingDeployment')).toHaveLength(0)
    expect(mocks.printError).toHaveBeenCalledWith(
      'Deployment failed: 2 of 2 services did not succeed'
    )
    expect(process.exitCode).toBe(1)
  })

  it('keeps discovering routing through network errors', async () => {
    byVersionScript([], [deployment({ status: 'COMPLETE' })], new Error('ETIMEDOUT'), [
      deployment({ status: 'COMPLETE' }),
      ROUTING_PENDING,
    ])

    await lift(['production'])

    expect(calls('GetRoutingDeployment')).toHaveLength(1)
    expect(mocks.printError).not.toHaveBeenCalled()
  })

  it('finishes without routing when none appears within two minutes', async () => {
    sequence([], [deployment({ status: 'COMPLETE' })])

    await lift(['production'])

    expect(calls('GetRoutingDeployment')).toHaveLength(0)
    expect(calls('DeploymentsByVersion').length).toBeGreaterThan(50)
    expect(mocks.printHeading).not.toHaveBeenCalled()
    expect(mocks.printError).not.toHaveBeenCalled()
  })

  it('stops discovering routing after Ctrl+C', async () => {
    let call = 0
    byVersionScript(() => {
      call++
      if (call === 3) sigintHandler()()
      return call === 1 ? [] : [deployment({ status: 'COMPLETE' })]
    })

    await lift(['production'])

    expect(calls('CancelLiftDeployment')[0][1]).toEqual({ id: 'dep_1' })
    expect(calls('GetRoutingDeployment')).toHaveLength(0)
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('stops polling routing after Ctrl+C, ignoring cancel errors', async () => {
    handlers.CancelLiftDeployment = () => {
      throw new Error('Deployment already complete')
    }
    handlers.GetRoutingDeployment = () => {
      sigintHandler()()
      return { deployment: { id: 'dep_r', status: 'RUNNING' } }
    }

    await lift(['production'])

    expect(calls('CancelLiftDeployment')).toHaveLength(1)
    expect(calls('GetRoutingDeployment')).toHaveLength(1)
    expect(calls('VersionRouteUrls')).toHaveLength(0)
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['CANCELLED', 'Routing was cancelled'],
    ['SKIPPED', 'Routing was skipped - A newer deployment already replaced this one.'],
  ])('exits non-zero on a %s routing deployment without fetching URLs', async (status, error) => {
    handlers.GetRoutingDeployment = () => ({
      deployment: {
        id: 'dep_r',
        status,
        lastMessage: status === 'SKIPPED' ? 'A newer deployment already replaced this one.' : null,
      },
    })

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(calls('VersionRouteUrls')).toHaveLength(0)
    expect(mocks.printError).toHaveBeenCalledWith(error)
  })

  it('retries routing polls and tolerates failed URL and DNS lookups', async () => {
    let call = 0
    handlers.GetRoutingDeployment = () => {
      call++
      if (call === 1) throw new Error('socket hang up')
      return { deployment: { id: 'dep_r', status: 'COMPLETE', lastMessage: 'Routes applied' } }
    }
    handlers.VersionRouteUrls = () => {
      throw new Error('Internal server error')
    }
    handlers.VersionDnsRecords = () => {
      throw new Error('Internal server error')
    }

    await lift(['production'])

    expect(calls('GetRoutingDeployment')).toHaveLength(2)
    expect(mocks.printHeading).not.toHaveBeenCalled()
    expect(mocks.printError).not.toHaveBeenCalled()
  })

  it('prints every live route and no DNS action when all records are managed', async () => {
    handlers.VersionRouteUrls = () => ({
      versionRouteUrls: [
        {
          url: 'https://shop.example.com',
          domain: 'shop.example.com',
          path: '/',
          serviceName: 'web',
        },
        {
          url: 'https://api.example.com',
          domain: 'api.example.com',
          path: '/',
          serviceName: 'api',
        },
      ],
    })
    handlers.VersionDnsRecords = () => ({
      versionDnsRecords: [
        { recordType: 'A', name: 'shop.example.com', value: 'd1.cloudfront.net', managed: true },
        { recordType: 'CNAME', name: 'api.example.com', value: 'd2.cloudfront.net', managed: true },
      ],
    })

    await lift(['production'])

    expect(logSpy).toHaveBeenCalledWith('  A      shop.example.com  d1.cloudfront.net')
    expect(logSpy).toHaveBeenCalledWith('  CNAME  api.example.com   d2.cloudfront.net')
    expect(logSpy).not.toHaveBeenCalledWith('\n  Add the records above at your DNS provider.')
    const printed = logSpy.mock.calls.map((call) => String(call[0])).join('\n')
    expect(printed).toContain('https://shop.example.com')
    expect(printed).toContain('https://api.example.com')
  })

  it('prints nothing extra when routing reports no URLs or records', async () => {
    handlers.VersionRouteUrls = () => ({ versionRouteUrls: [] })
    handlers.VersionDnsRecords = () => ({ versionDnsRecords: [] })

    await lift(['production'])

    expect(mocks.printHeading).not.toHaveBeenCalled()
  })

  it('counts several background teardowns and tolerates a failed cleanup lookup', async () => {
    const teardowns = [
      { id: 'dep_t1', deploymentType: 'teardown', status: 'PENDING' },
      { id: 'dep_t2', deploymentType: 'teardown', status: 'PENDING' },
    ]
    sequence([], [deployment({ status: 'COMPLETE' }), ROUTING_PENDING, ...teardowns])

    await lift(['production'])

    const lookups = calls('DeploymentsByVersion').length
    expect(lookups).toBe(4)

    mocks.graphqlRequest.mockClear()
    let dnsDone = false
    handlers.VersionDnsRecords = () => {
      dnsDone = true
      return { versionDnsRecords: [] }
    }
    byVersionScript(() => {
      if (dnsDone) throw new Error('ECONNRESET')
      return [deployment({ status: 'COMPLETE' }), ROUTING_PENDING]
    })

    await lift(['production'])

    expect(mocks.printError).not.toHaveBeenCalled()
  })

  it('reports nothing to clean up when no teardown appears within 30 seconds', async () => {
    byVersionScript(
      [],
      [deployment({ status: 'COMPLETE' }), ROUTING_PENDING],
      [deployment({ status: 'COMPLETE' }), ROUTING_PENDING],
      new Error('ECONNRESET'),
      [deployment({ status: 'COMPLETE' }), ROUTING_PENDING]
    )

    await lift(['production', '--wait-for-cleanup'])

    expect(mocks.printError).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it('stops discovering cleanup after Ctrl+C', async () => {
    let dnsDone = false
    handlers.VersionDnsRecords = () => {
      dnsDone = true
      sigintHandler()()
      return { versionDnsRecords: [] }
    }
    byVersionScript(() => (dnsDone ? [] : [deployment({ status: 'COMPLETE' }), ROUTING_PENDING]))

    await lift(['production', '--wait-for-cleanup'])

    expect(calls('CancelLiftDeployment')).toHaveLength(1)
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('resolves pending cleanups as cancelled after Ctrl+C', async () => {
    let cleanupPolls = 0
    let dnsDone = false
    handlers.VersionDnsRecords = () => {
      dnsDone = true
      return { versionDnsRecords: [] }
    }
    byVersionScript(() => {
      if (!dnsDone) return [deployment({ status: 'COMPLETE' }), ROUTING_PENDING]
      cleanupPolls++
      if (cleanupPolls === 2) sigintHandler()()
      return [
        { id: 'dep_t', serviceName: 'old-web', deploymentType: 'teardown', status: 'running' },
      ]
    })

    await lift(['production', '--wait-for-cleanup'])

    expect(calls('CancelLiftDeployment')).toHaveLength(1)
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('settles failed and cancelled teardowns and retries cleanup polls', async () => {
    const teardown = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
      id,
      deploymentType: 'teardown',
      status,
      ...extra,
    })
    let dnsDone = false
    handlers.VersionDnsRecords = () => {
      dnsDone = true
      return { versionDnsRecords: [] }
    }
    const cleanupResponses: (unknown[] | Error)[] = [
      [teardown('dep_t1', 'pending'), teardown('dep_t2', 'running', { serviceName: 'old-api' })],
      [
        teardown('dep_t1', 'processing', { lastMessage: 'Deleting stack' }),
        teardown('dep_t2', 'running', { serviceName: 'old-api' }),
      ],
      new Error('ECONNRESET'),
      [
        teardown('dep_t1', 'FAILED', { lastMessage: 'Stack in use' }),
        teardown('dep_t2', 'CANCELLED', { serviceName: 'old-api' }),
      ],
    ]
    byVersionScript(() => {
      if (!dnsDone) return [deployment({ status: 'COMPLETE' }), ROUTING_PENDING]
      const next = cleanupResponses.length > 1 ? cleanupResponses.shift() : cleanupResponses[0]
      if (next instanceof Error) throw next
      return next ?? []
    })

    await lift(['production', '--wait-for-cleanup'])

    expect(mocks.printError).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
    expect(mocks.removeStagingDir).toHaveBeenCalledWith(workingDir)
  })

  it('uses a generic message when the version cannot be created and says nothing', async () => {
    handlers.CreateVersion = () => ({ createVersion: { success: true, versionId: null } })

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith('Failed to create version')
  })

  it('does not reprint errors Listr already rendered', async () => {
    handlers.CreateVersion = () => {
      throw new Error('Listr task list failed')
    }

    await expect(lift(['production'])).rejects.toThrow(ExitError)

    expect(mocks.printError).not.toHaveBeenCalled()
    expect(mocks.removeStagingDir).toHaveBeenCalledWith(workingDir)
  })

  it('exits when --file points at a missing file', async () => {
    await expect(lift(['production', '--file', 'missing.yml'])).rejects.toThrow(ExitError)

    expect(mocks.printError).toHaveBeenCalledWith(
      `No gantry.yml or gantry.yaml found in ${workingDir}`
    )
  })
})

describe('envBlockedTitle', () => {
  it('names one blocked file and the .gantryignore line that re-includes it', () => {
    expect(envBlockedTitle(['.env'])).toBe(
      'Copy project files (left out env file: .env; add "!<path>" to .gantryignore to deploy one)'
    )
  })

  it('lists every blocked file', () => {
    expect(envBlockedTitle(['.env', 'apps/api/.env.local'])).toBe(
      'Copy project files (left out env files: .env, apps/api/.env.local; add "!<path>" to .gantryignore to deploy one)'
    )
  })
})

describe('getPhaseDisplay', () => {
  type VersionDeployment = Parameters<typeof getPhaseDisplay>[0]
  type Step = NonNullable<VersionDeployment['steps']>[number]

  const step = (phase: Step['phase'], status: Step['status'] = 'PROCESSING'): Step => ({
    id: 'step_1',
    stepType: 'deploy',
    status,
    phase,
    executor: 'WORKER',
    cliTask: null,
    cliStatus: null,
    sequence: 1,
  })
  const versionDeployment = (
    steps: Step[],
    status: VersionDeployment['status'] = 'RUNNING'
  ): VersionDeployment => ({
    id: 'dep_1',
    status,
    scope: null,
    deploymentType: null,
    lastMessage: null,
    serviceName: 'web',
    steps,
  })

  it.each([
    ['BUILDING', 'Building'],
    ['SETUP', 'Setup'],
    ['UPLOADING', 'Uploading'],
    ['DEPLOYING', 'Deploying'],
    ['GO_LIVE', 'Go Live'],
    ['POST_DEPLOY', 'Cleanup'],
  ] as const)('labels the %s phase as %s', (phase, label) => {
    expect(getPhaseDisplay(versionDeployment([step(phase)]))).toBe(label)
  })

  it.each(['AWAITING_CLI', 'QUEUED', 'MANIFEST_REQUIRED'] as const)(
    'treats a %s step as the active phase',
    (status) => {
      expect(getPhaseDisplay(versionDeployment([step('GO_LIVE', status)]))).toBe('Go Live')
    }
  )

  it('falls back to the deployment status when no step is active', () => {
    expect(getPhaseDisplay(versionDeployment([step('GO_LIVE', 'COMPLETE')], 'COMPLETE'))).toBe(
      'COMPLETE'
    )
  })
})
