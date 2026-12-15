import { spawn } from 'child_process'
import type { ChildProcess } from 'child_process'
import * as crypto from 'crypto'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { PassThrough } from 'stream'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { graphqlRequest } from './client'
import {
  assertArtifactFits,
  cleanStagingDir,
  copyToStagingDir,
  executeCliTask,
  getStagingDirPath,
  isPathExcluded,
  removeStagingDir,
} from './tasks'
import type {
  ArtifactUploadInputs,
  ContainerPushInputs,
  LocalBuildInputs,
  ObjectUploadInputs,
  TaskContext,
} from './tasks'

vi.mock('child_process', () => ({
  spawn: vi.fn(),
}))

vi.mock('./client', () => ({
  graphqlRequest: vi.fn(),
}))

const s3 = vi.hoisted(() => ({
  clientConfigs: [] as unknown[],
  send: vi.fn(),
}))

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = s3.send
    constructor(config: unknown) {
      s3.clientConfigs.push(config)
    }
  },
  PutObjectCommand: class {
    constructor(
      readonly input: { Bucket: string; Key: string; Body: Buffer; ContentType: string }
    ) {}
  },
  GetObjectCommand: class {
    constructor(readonly input: { Bucket: string; Key: string }) {}
  },
  ListObjectsV2Command: class {
    constructor(readonly input: { Bucket: string; Prefix: string; ContinuationToken?: string }) {}
  },
}))

const s3Object = (content: string) => ({
  Body: { transformToByteArray: () => Promise.resolve(new TextEncoder().encode(content)) },
})

const sourceCredentials = {
  accessKeyId: 'ASIASOURCEREAD',
  secretAccessKey: 'source-secret',
  sessionToken: 'source-token',
}

interface S3Command {
  input: Record<string, unknown>
}

const mockSpawn = vi.mocked(spawn)
const mockGraphqlRequest = vi.mocked(graphqlRequest)

interface SpawnCall {
  command: string
  args: string[]
  shell: unknown
  stdin: string
}

let spawnCalls: SpawnCall[] = []
let exitCodeFor: (args: string[]) => number = () => 0

beforeEach(() => {
  spawnCalls = []
  exitCodeFor = () => 0
  mockSpawn.mockReset()
  mockSpawn.mockImplementation(((command: string, args: string[], options: { shell?: unknown }) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough
      stderr: PassThrough
      stdin: PassThrough
    }
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new PassThrough()
    const call: SpawnCall = { command, args, shell: options.shell, stdin: '' }
    spawnCalls.push(call)
    child.stdin.on('data', (chunk: Buffer) => {
      call.stdin += chunk.toString()
    })
    setImmediate(() => child.emit('close', exitCodeFor(args)))
    return child as unknown as ChildProcess
  }) as unknown as typeof spawn)
})

describe('isPathExcluded', () => {
  it('returns false when no patterns are provided', () => {
    expect(isPathExcluded('wp-content/uploads/a.jpg')).toBe(false)
    expect(isPathExcluded('wp-content/uploads/a.jpg', [])).toBe(false)
  })

  it('matches a nested-path glob against the full relative path', () => {
    expect(isPathExcluded('wp-content/uploads/2026/06/a.jpg', ['wp-content/uploads/**'])).toBe(true)
    expect(isPathExcluded('wp-content/themes/x/style.css', ['wp-content/uploads/**'])).toBe(false)
  })

  it('matches extension globs at any depth', () => {
    expect(isPathExcluded('a/b/c.log', ['**/*.log'])).toBe(true)
    expect(isPathExcluded('top.log', ['**/*.log'])).toBe(true)
    expect(isPathExcluded('a/b/c.txt', ['**/*.log'])).toBe(false)
  })

  it('matches a top-level directory glob', () => {
    expect(isPathExcluded('vendor/aws/sdk.php', ['vendor/**'])).toBe(true)
    expect(isPathExcluded('app/vendor/x.php', ['vendor/**'])).toBe(false)
  })

  it('normalizes leading ./ and backslashes so matching is path-format agnostic', () => {
    expect(isPathExcluded('./wp-content/uploads/a.jpg', ['wp-content/uploads/**'])).toBe(true)
    expect(isPathExcluded('wp-content\\uploads\\a.jpg', ['wp-content/uploads/**'])).toBe(true)
  })

  it('returns true if any pattern matches', () => {
    expect(isPathExcluded('readme.md', ['**/*.php', '**/*.md'])).toBe(true)
    expect(isPathExcluded('index.php', ['**/*.php', '**/*.md'])).toBe(true)
    expect(isPathExcluded('index.html', ['**/*.php', '**/*.md'])).toBe(false)
  })
})

const context = (overrides: Partial<TaskContext> = {}): TaskContext => ({
  stagingDir: '/stage',
  cwd: '/cwd',
  ...overrides,
})

const localBuild = (overrides: Partial<LocalBuildInputs> = {}): LocalBuildInputs => ({
  __typename: 'LocalBuildCliInputs',
  stepId: 'step-1',
  serviceName: 'api',
  versionTag: 'v3',
  projectId: 'p9ue62',
  projectSlug: 'shop',
  buildCommands: null,
  dockerfile: null,
  workingDir: null,
  dockerTarget: null,
  namedBuildName: null,
  architecture: null,
  buildArgs: null,
  buildEnv: null,
  buildSecrets: null,
  ...overrides,
})

const objectUpload = (overrides: Partial<ObjectUploadInputs> = {}): ObjectUploadInputs => ({
  __typename: 'ObjectUploadCliInputs',
  stepId: 'step-1',
  sourcePath: 'dist',
  includePatterns: null,
  excludePatterns: null,
  source: null,
  ...overrides,
})

const containerPush = (overrides: Partial<ContainerPushInputs> = {}): ContainerPushInputs => ({
  __typename: 'ContainerPushCliInputs',
  stepId: 'step-1',
  imageUri: '123456789.dkr.ecr.us-east-1.amazonaws.com/my-repo:v1',
  localImageTag: 'p9ue62-my-api-api-docker:v3',
  registryEndpoint: 'https://123456789.dkr.ecr.us-east-1.amazonaws.com',
  registryUsername: 'AWS',
  registryPassword: 'test-password',
  source: null,
  ...overrides,
})

const artifactUpload = (overrides: Partial<ArtifactUploadInputs> = {}): ArtifactUploadInputs => ({
  __typename: 'ArtifactUploadCliInputs',
  stepId: 'step-1',
  provider: 'aws',
  bucketName: 'artifacts',
  objectKey: 'svc/v3.zip',
  region: 'us-east-1',
  maxArtifactBytes: 50 * 1024 * 1024,
  packageSourcePath: '.',
  excludePatterns: null,
  source: null,
  aws: { accessKeyId: 'AKIA', secretAccessKey: 'secret', sessionToken: 'token' },
  ...overrides,
})

describe('executeCliTask', () => {
  describe('container-push', () => {
    const imageUri = '123456789.dkr.ecr.us-east-1.amazonaws.com/my-repo:v1'
    const localImageTag = 'p9ue62-my-api-api-docker:v3'
    const registryEndpoint = 'https://123456789.dkr.ecr.us-east-1.amazonaws.com'
    const registryPassword = 'pa$$word;$(touch pwned)`id`'

    it('throws when imageUri is missing', async () => {
      await expect(executeCliTask(containerPush({ imageUri: '' }), context())).rejects.toThrow(
        'imageUri is required for container-push task'
      )
    })

    it('throws when localImageTag is missing', async () => {
      await expect(executeCliTask(containerPush({ localImageTag: '' }), context())).rejects.toThrow(
        'localImageTag is required for container-push task'
      )
    })

    it.each([null, ''])('refuses to push without a registry password (%j)', async (password) => {
      await expect(
        executeCliTask(containerPush({ registryPassword: password }), context())
      ).rejects.toThrow('Registry credentials are required for container-push task')
      expect(spawnCalls).toEqual([])
    })

    it('runs docker in the working directory', async () => {
      await executeCliTask(containerPush(), context())

      expect(mockSpawn).toHaveBeenCalledWith(
        'docker',
        expect.any(Array),
        expect.objectContaining({ cwd: '/cwd' })
      )
    })

    it('signs in with the server-sent username and passes the password on stdin only', async () => {
      await executeCliTask(
        containerPush({
          registryEndpoint,
          registryUsername: 'oauth2accesstoken',
          registryPassword,
        }),
        context()
      )

      const [login, tag, push] = spawnCalls
      expect(login.args).toEqual([
        'login',
        '--username=oauth2accesstoken',
        '--password-stdin',
        registryEndpoint,
      ])
      expect(login.shell).toBe(false)
      expect(login.stdin).toBe(registryPassword)
      for (const call of spawnCalls) {
        expect(call.args.join(' ')).not.toContain(registryPassword)
      }
      expect(tag.args).toEqual(['tag', localImageTag, imageUri])
      expect(push.args).toEqual(['push', imageUri])
    })

    it('keeps the password out of the error when docker login fails', async () => {
      exitCodeFor = (args) => (args[0] === 'login' ? 1 : 0)

      const error = await executeCliTask(containerPush({ registryPassword }), context()).catch(
        (e: unknown) => e as Error
      )

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('Docker command failed with exit code 1')
      expect((error as Error).message).not.toContain(registryPassword)
      expect(spawnCalls).toHaveLength(1)
    })

    it.each([
      [containerPush({ imageUri: 'repo:v1; touch x' }), /Invalid image URI/],
      [containerPush({ localImageTag: '$(touch x)' }), /Invalid local image tag/],
      [containerPush({ registryEndpoint: '--help' }), /Invalid container registry endpoint/],
      [containerPush({ registryEndpoint: '' }), /Invalid container registry endpoint/],
    ])('rejects invalid references before running docker (%#)', async (inputs, message) => {
      await expect(executeCliTask(inputs, context())).rejects.toThrow(message)
      expect(spawnCalls).toHaveLength(0)
    })

    it('returns success with imageUri and localImageTag', async () => {
      const result = await executeCliTask(
        containerPush({ imageUri: 'my-repo:v1', localImageTag: 'gantry-build:api-worker-v1' }),
        context()
      )

      expect(result).toEqual({
        outputs: {
          containerPush: {
            imageUri: 'my-repo:v1',
            localImageTag: 'gantry-build:api-worker-v1',
            success: true,
          },
        },
      })
    })
  })

  describe('local-build', () => {
    const dockerBuild = (overrides: Partial<LocalBuildInputs> = {}) =>
      localBuild({ dockerfile: 'Dockerfile', architecture: 'arm64', ...overrides })

    it('builds for the architecture in the step inputs', async () => {
      await executeCliTask(dockerBuild({ architecture: 'x86_64' }), context())

      expect(spawnCalls[0]?.args).toEqual([
        'build',
        '-t',
        'p9ue62-shop-api:v3',
        '-f',
        'Dockerfile',
        '--platform',
        'linux/amd64',
        '.',
      ])
    })

    it('refuses a Docker build with no architecture', async () => {
      await expect(executeCliTask(dockerBuild({ architecture: null }), context())).rejects.toThrow(
        'The build step for api has no CPU architecture'
      )
      expect(spawnCalls).toHaveLength(0)
    })

    it('passes hostile build arg values through as single literal argv elements', async () => {
      const buildArgs = [
        { name: 'SUBST', value: '$(touch x)' },
        { name: 'TICKS', value: '`touch x`' },
        { name: 'SEMI', value: 'a; rm -rf /' },
        { name: 'SPACES', value: 'hello world' },
      ]

      const result = await executeCliTask(
        dockerBuild({ dockerTarget: 'runtime', buildArgs }),
        context()
      )

      expect(spawnCalls).toHaveLength(1)
      expect(spawnCalls[0]).toEqual({
        command: 'docker',
        args: [
          'build',
          '-t',
          'p9ue62-shop-api:v3',
          '-f',
          'Dockerfile',
          '--platform',
          'linux/arm64',
          '--target',
          'runtime',
          '--build-arg',
          'SUBST=$(touch x)',
          '--build-arg',
          'TICKS=`touch x`',
          '--build-arg',
          'SEMI=a; rm -rf /',
          '--build-arg',
          'SPACES=hello world',
          '.',
        ],
        shell: false,
        stdin: '',
      })
      expect(mockSpawn).toHaveBeenCalledWith(
        'docker',
        expect.any(Array),
        expect.objectContaining({ cwd: '/stage' })
      )
      expect(result.outputs.localBuild?.localImageTag).toBe('p9ue62-shop-api:v3')
    })

    it('masks build arg values when the docker build fails', async () => {
      exitCodeFor = () => 1

      const error = await executeCliTask(
        dockerBuild({ buildArgs: [{ name: 'TOKEN', value: 'sup3rs3cret' }] }),
        context()
      ).catch((e: unknown) => e as Error)

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('--build-arg TOKEN=***')
      expect((error as Error).message).not.toContain('sup3rs3cret')
    })

    it('rejects an invalid build arg key before running docker', async () => {
      await expect(
        executeCliTask(dockerBuild({ buildArgs: [{ name: 'X;id', value: 'v' }] }), context())
      ).rejects.toThrow(/Invalid Docker build arg name/)
      expect(spawnCalls).toHaveLength(0)
    })

    it('rejects an invalid image tag before running docker', async () => {
      await expect(
        executeCliTask(dockerBuild({ namedBuildName: 'API Server' }), context())
      ).rejects.toThrow(/not a valid Docker image reference/)
      expect(spawnCalls).toHaveLength(0)
    })

    it('still runs user build commands through a shell', async () => {
      await executeCliTask(localBuild({ buildCommands: ['npm ci && npm run build'] }), context())

      expect(mockSpawn).toHaveBeenCalledWith(
        'npm ci && npm run build',
        [],
        expect.objectContaining({ shell: true })
      )
    })
  })

  describe('object-upload', () => {
    let root: string
    let outside: string
    let fetchMock: ReturnType<
      typeof vi.fn<(url: string, init: { body: Buffer }) => Promise<unknown>>
    >
    let uploadsFor: (manifest: { path: string; hash: string }[]) => unknown[]
    let beforeUpload: () => void

    const write = (base: string, rel: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true })
      fs.writeFileSync(path.join(base, rel), content)
    }

    const presigned = (p: string) => ({
      path: p,
      key: `site/${p}`,
      url: `https://bucket.s3.amazonaws.com/site/${p}?sig=1`,
      contentType: 'text/plain',
    })

    const upload = (sourcePath = 'dist') =>
      executeCliTask(objectUpload({ sourcePath }), context({ stagingDir: root }))

    const uploadedBodies = () =>
      Object.fromEntries(
        fetchMock.mock.calls.map(([url, init]) => [
          new URL(url).pathname.replace('/site/', ''),
          init.body.toString(),
        ])
      )

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'gantry-upload-root-'))
      outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gantry-upload-outside-'))
      write(outside, 'secret.txt', 'outside secret')
      write(root, 'dist/index.html', '<html></html>')

      uploadsFor = (manifest) => manifest.map((f) => presigned(f.path))
      beforeUpload = () => undefined
      let submitted: { path: string; hash: string }[] = []
      mockGraphqlRequest.mockReset()
      mockGraphqlRequest.mockImplementation(
        (query: string, variables?: Record<string, unknown>) => {
          if (query.includes('SubmitManifest')) {
            submitted = (variables as { input: { files: typeof submitted } }).input.files
            return Promise.resolve({ submitManifest: { success: true } })
          }
          beforeUpload()
          return Promise.resolve({
            deploymentStep: {
              id: 'step-1',
              status: 'AWAITING_CLI',
              cliInputs: {
                __typename: 'ObjectUploadCliInputs',
                uploadUrls: { store: uploadsFor(submitted) },
              },
            },
          })
        }
      )

      fetchMock = vi.fn((_url: string, _init: { body: Buffer }) =>
        Promise.resolve<unknown>({ ok: true, status: 200, statusText: 'OK' })
      )
      vi.stubGlobal('fetch', fetchMock)
    })

    afterEach(() => {
      vi.unstubAllGlobals()
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    })

    it('uploads through in-root file and directory symlinks', async () => {
      write(root, 'shared/logo.svg', '<svg/>')
      write(root, 'assets/app.js', 'js')
      fs.symlinkSync('../shared/logo.svg', path.join(root, 'dist', 'logo.svg'))
      fs.symlinkSync('../assets', path.join(root, 'dist', 'assets'))

      const result = await upload()

      expect(result.outputs.objectUpload?.uploadedFiles).toBe(3)
      expect(uploadedBodies()).toEqual({
        'index.html': '<html></html>',
        'logo.svg': '<svg/>',
        'assets/app.js': 'js',
      })
    })

    it('does not loop on a directory symlink cycle', async () => {
      fs.symlinkSync('..', path.join(root, 'dist', 'loop'))

      const result = await upload('.')

      expect(Object.keys(uploadedBodies())).toEqual(['dist/index.html'])
      expect(result.outputs.objectUpload?.uploadedFiles).toBe(1)
    })

    it('rejects a file symlink that escapes the project', async () => {
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'dist', 'leak.txt'))

      await expect(upload()).rejects.toThrow(
        '"leak.txt" is a symlink that points outside the project directory'
      )
      expect(mockGraphqlRequest).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('rejects a directory symlink that escapes the project', async () => {
      fs.symlinkSync(outside, path.join(root, 'dist', 'ext'))

      await expect(upload()).rejects.toThrow(/"ext" is a symlink that points outside/)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('rejects a broken symlink', async () => {
      fs.symlinkSync('missing.txt', path.join(root, 'dist', 'broken.txt'))

      await expect(upload()).rejects.toThrow(/"broken.txt": it is missing or a broken symlink/)
    })

    it('rejects a source_dir outside the project', async () => {
      await expect(upload(path.relative(root, outside))).rejects.toThrow(
        /resolves outside the project directory/
      )
    })

    it('accepts an in-project source_dir whose name starts with two dots', async () => {
      write(root, '..data/index.html', '<html></html>')

      await upload('..data')

      expect(uploadedBodies()).toEqual({ 'index.html': '<html></html>' })
    })

    it('rejects a source_dir that is a symlink out of the project', async () => {
      fs.symlinkSync(outside, path.join(root, 'public'))

      await expect(upload('public')).rejects.toThrow(/resolves outside the project directory/)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('rejects an API-supplied ../ path without uploading the valid entries', async () => {
      uploadsFor = () => [presigned('index.html'), presigned('../outside.txt')]

      await expect(upload('dist')).rejects.toThrow(/"\.\.\/outside\.txt": path must be relative/)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it.each([
      [
        'a path not in the manifest',
        () => [presigned('other.html')],
        /not in the submitted manifest/,
      ],
      ['an absolute path', () => [presigned('/etc/passwd')], /path must be relative/],
      ['a traversal segment', () => [presigned('sub/../../x')], /path must be relative/],
      [
        'a non-https URL',
        () => [{ ...presigned('index.html'), url: 'http://bucket/index.html' }],
        /must use https/,
      ],
      [
        'an invalid URL',
        () => [{ ...presigned('index.html'), url: 'not a url' }],
        /upload URL is invalid/,
      ],
    ])('rejects %s before uploading anything', async (_label, uploads, message) => {
      uploadsFor = uploads

      await expect(upload()).rejects.toThrow(message)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('rejects a manifest file swapped for an escaping symlink after the scan', async () => {
      beforeUpload = () => {
        fs.rmSync(path.join(root, 'dist', 'index.html'))
        fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'dist', 'index.html'))
      }

      await expect(upload()).rejects.toThrow(/points outside the project directory/)
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  describe('artifact-upload', () => {
    it('rejects a source_dir outside the project before zipping', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gantry-artifact-'))
      try {
        await expect(
          executeCliTask(artifactUpload({ packageSourcePath: '..' }), context({ stagingDir: root }))
        ).rejects.toThrow('source_dir ".." resolves outside the project directory')
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    })
  })

  describe('assertArtifactFits', () => {
    const limit = 50 * 1024 * 1024

    it('accepts an artifact at or below the limit', () => {
      expect(() => {
        assertArtifactFits(0, limit, '/work/dist')
      }).not.toThrow()
      expect(() => {
        assertArtifactFits(limit, limit, '/work/dist')
      }).not.toThrow()
    })

    it('reports size, limit, and source path when the artifact exceeds the limit', () => {
      expect(() => {
        assertArtifactFits(limit + 1, limit, '/work/dist')
      }).toThrow(
        /deployment artifact is .* MB, which exceeds the 50 MB limit\..*\/work\/dist.*source_dir/s
      )
    })
  })
})

describe('copyToStagingDir', () => {
  let projectDir: string

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gantry-staging-'))
  })

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true })
  })

  const staged = (...segments: string[]) => path.join(getStagingDirPath(projectDir), ...segments)

  /** `lift` always cleans before it copies; `copyToStagingDir` assumes that. */
  const stage = (useGitignore: boolean) => {
    cleanStagingDir(projectDir)
    copyToStagingDir(projectDir, useGitignore)
  }

  it('recreates a symlink to a file instead of copying its target', () => {
    // The `node_modules/.bin/*` shape: a link whose target resolves imports
    // relative to its own directory, so a flattened copy breaks at runtime.
    fs.mkdirSync(path.join(projectDir, 'pkg', 'bin'), { recursive: true })
    fs.mkdirSync(path.join(projectDir, '.bin'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'pkg', 'bin', 'cli.js'), "import '../dist/cli.js'\n")
    fs.symlinkSync('../pkg/bin/cli.js', path.join(projectDir, '.bin', 'tool'))

    stage(false)

    const link = staged('.bin', 'tool')
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    expect(fs.readlinkSync(link)).toBe('../pkg/bin/cli.js')
    // Resolves through the link to the copied target, so the binary still runs.
    expect(fs.readFileSync(link, 'utf-8')).toBe("import '../dist/cli.js'\n")
  })

  it('recreates a symlink to a directory rather than throwing EISDIR', () => {
    fs.mkdirSync(path.join(projectDir, 'real'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'real', 'a.txt'), 'a')
    fs.symlinkSync('real', path.join(projectDir, 'aliased'))

    expect(() => {
      stage(false)
    }).not.toThrow()

    expect(fs.lstatSync(staged('aliased')).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(staged('aliased', 'a.txt'), 'utf-8')).toBe('a')
  })

  it('skips a gitignored symlink', () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), 'node_modules/\n')
    fs.mkdirSync(path.join(projectDir, 'node_modules'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'target.js'), 'x')
    fs.symlinkSync('../target.js', path.join(projectDir, 'node_modules', 'link.js'))

    stage(true)

    expect(fs.existsSync(staged('node_modules'))).toBe(false)
  })

  it('copies regular files and skips the staging directory itself', () => {
    fs.writeFileSync(path.join(projectDir, 'index.html'), '<html></html>')
    fs.mkdirSync(path.join(projectDir, '.gantry'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, '.gantry', 'stale.txt'), 'old')

    stage(false)

    expect(fs.readFileSync(staged('index.html'), 'utf-8')).toBe('<html></html>')
    expect(fs.existsSync(staged('.gantry'))).toBe(false)
  })

  it('applies a nested .gitignore relative to its own directory', () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), 'node_modules/\n')
    fs.mkdirSync(path.join(projectDir, 'nested', 'deeper'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'nested', '.gitignore'), 'secrets.json\n/local.txt\n')
    fs.writeFileSync(path.join(projectDir, 'nested', 'secrets.json'), '{"key":"1"}')
    fs.writeFileSync(path.join(projectDir, 'nested', 'local.txt'), 'x')
    fs.writeFileSync(path.join(projectDir, 'nested', 'deeper', 'secrets.json'), '{"key":"2"}')
    fs.writeFileSync(path.join(projectDir, 'nested', 'deeper', 'local.txt'), 'kept')
    fs.writeFileSync(path.join(projectDir, 'secrets.json'), '{"root":true}')

    stage(true)

    expect(fs.existsSync(staged('nested', 'secrets.json'))).toBe(false)
    expect(fs.existsSync(staged('nested', 'deeper', 'secrets.json'))).toBe(false)
    expect(fs.existsSync(staged('nested', 'local.txt'))).toBe(false)
    expect(fs.readFileSync(staged('nested', 'deeper', 'local.txt'), 'utf-8')).toBe('kept')
    expect(fs.existsSync(staged('nested', '.gitignore'))).toBe(true)
    // Sibling rules do not leak upward.
    expect(fs.readFileSync(staged('secrets.json'), 'utf-8')).toBe('{"root":true}')
  })

  it('lets a child .gitignore negation override its parent', () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), '*.log\n')
    fs.mkdirSync(path.join(projectDir, 'logs'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'logs', '.gitignore'), '!keep.log\n')
    fs.writeFileSync(path.join(projectDir, 'logs', 'keep.log'), 'kept')
    fs.writeFileSync(path.join(projectDir, 'logs', 'drop.log'), 'x')
    fs.writeFileSync(path.join(projectDir, 'top.log'), 'x')

    stage(true)

    expect(fs.readFileSync(staged('logs', 'keep.log'), 'utf-8')).toBe('kept')
    expect(fs.existsSync(staged('logs', 'drop.log'))).toBe(false)
    expect(fs.existsSync(staged('top.log'))).toBe(false)
  })

  it('keeps directories but drops contents for the Laravel "*" / "!.gitignore" pattern', () => {
    fs.mkdirSync(path.join(projectDir, 'storage', 'cache', 'data'), { recursive: true })
    fs.writeFileSync(
      path.join(projectDir, 'storage', 'cache', '.gitignore'),
      '*\n!data/\n!.gitignore\n'
    )
    fs.writeFileSync(
      path.join(projectDir, 'storage', 'cache', 'data', '.gitignore'),
      '*\n!.gitignore\n'
    )
    fs.writeFileSync(path.join(projectDir, 'storage', 'cache', 'data', 'abc'), 'cached')
    fs.writeFileSync(path.join(projectDir, 'storage', 'cache', 'stale'), 'cached')

    stage(true)

    expect(fs.existsSync(staged('storage', 'cache', '.gitignore'))).toBe(true)
    expect(fs.existsSync(staged('storage', 'cache', 'data', '.gitignore'))).toBe(true)
    expect(fs.existsSync(staged('storage', 'cache', 'data', 'abc'))).toBe(false)
    expect(fs.existsSync(staged('storage', 'cache', 'stale'))).toBe(false)
  })

  it('keeps legitimate public dotfiles', () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), '.env\n')
    fs.mkdirSync(path.join(projectDir, 'public', '.well-known'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'public', '.well-known', 'security.txt'), 'x')
    fs.writeFileSync(path.join(projectDir, 'public', '.htaccess'), 'RewriteEngine On')
    fs.writeFileSync(path.join(projectDir, 'public', '.nojekyll'), '')

    stage(true)

    expect(fs.existsSync(staged('public', '.well-known', 'security.txt'))).toBe(true)
    expect(fs.existsSync(staged('public', '.htaccess'))).toBe(true)
    expect(fs.existsSync(staged('public', '.nojekyll'))).toBe(true)
  })

  it('ignores every .gitignore when use_gitignore is false', () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), '*.php\n')
    fs.mkdirSync(path.join(projectDir, 'nested'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'nested', '.gitignore'), 'cache.db\n')
    fs.writeFileSync(path.join(projectDir, 'index.php'), '<?php')
    fs.writeFileSync(path.join(projectDir, 'nested', 'cache.db'), 'x')

    stage(false)

    expect(fs.existsSync(staged('index.php'))).toBe(true)
    expect(fs.existsSync(staged('nested', 'cache.db'))).toBe(true)
  })

  describe('.env files and .gantryignore', () => {
    const write = (relativePath: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(projectDir, relativePath)), { recursive: true })
      fs.writeFileSync(path.join(projectDir, relativePath), content)
    }

    const stageReporting = (useGitignore: boolean) => {
      cleanStagingDir(projectDir)
      return copyToStagingDir(projectDir, useGitignore)
    }

    it.each([true, false])(
      'leaves out .env files at any depth and reports them (use_gitignore %s)',
      (useGitignore) => {
        write('.env', 'DB_PASSWORD=hunter2')
        write('.env.local', 'API_KEY=sk_live_51Hx')
        write('apps/api/.env.production', 'STRIPE_KEY=sk_live_51Hy')

        const blocked = stageReporting(useGitignore)

        expect(fs.existsSync(staged('.env'))).toBe(false)
        expect(fs.existsSync(staged('.env.local'))).toBe(false)
        expect(fs.existsSync(staged('apps', 'api', '.env.production'))).toBe(false)
        expect(blocked.sort()).toEqual(['.env', '.env.local', 'apps/api/.env.production'])
      }
    )

    it('stages .env.example', () => {
      write('.env.example', 'DB_PASSWORD=')

      expect(stageReporting(true)).toEqual([])
      expect(fs.readFileSync(staged('.env.example'), 'utf-8')).toBe('DB_PASSWORD=')
    })

    it('does not report an .env file the project already gitignores', () => {
      write('.gitignore', '.env\n')
      write('.env', 'DB_PASSWORD=hunter2')

      expect(stageReporting(true)).toEqual([])
      expect(fs.existsSync(staged('.env'))).toBe(false)
    })

    it.each([true, false])(
      're-includes an .env file negated in .gantryignore (use_gitignore %s)',
      (useGitignore) => {
        write('.gantryignore', '!.env.production\n')
        write('.env.production', 'NEXT_PUBLIC_API_URL=https://api.example.com')
        write('.env', 'DB_PASSWORD=hunter2')

        expect(stageReporting(useGitignore)).toEqual(['.env'])
        expect(fs.readFileSync(staged('.env.production'), 'utf-8')).toBe(
          'NEXT_PUBLIC_API_URL=https://api.example.com'
        )
      }
    )

    it('re-includes an .env file negated in .gitignore', () => {
      write('.gitignore', '!.env.production\n')
      write('.env.production', 'NEXT_PUBLIC_API_URL=https://api.example.com')

      expect(stageReporting(true)).toEqual([])
      expect(fs.existsSync(staged('.env.production'))).toBe(true)
    })

    it('lets a root .gantryignore re-include a file a nested .gitignore ignores', () => {
      write('wp-content/plugins/.gitignore', '*.php\n')
      write('wp-content/plugins/mine.php', '<?php')
      write('wp-content/plugins/vendor.php', '<?php')
      write('.gantryignore', '!wp-content/plugins/mine.php\n')

      stageReporting(true)

      expect(fs.existsSync(staged('wp-content', 'plugins', 'mine.php'))).toBe(true)
      expect(fs.existsSync(staged('wp-content', 'plugins', 'vendor.php'))).toBe(false)
    })

    it('excludes a committed file listed in .gantryignore', () => {
      write('docs/.gantryignore', 'drafts/\n')
      write('docs/drafts/launch.md', '# Draft')
      write('docs/index.md', '# Docs')

      stageReporting(true)

      expect(fs.existsSync(staged('docs', 'drafts'))).toBe(false)
      expect(fs.existsSync(staged('docs', 'index.md'))).toBe(true)
    })

    it('re-includes a file inside an ignored directory with the parent-directory workaround', () => {
      write('.gitignore', 'vendor/\n')
      write('vendor/autoload.php', '<?php')
      write('vendor/composer/installed.php', '<?php')
      write('.gantryignore', '!vendor/\nvendor/*\n!vendor/autoload.php\n')

      stageReporting(true)

      expect(fs.existsSync(staged('vendor', 'autoload.php'))).toBe(true)
      expect(fs.existsSync(staged('vendor', 'composer'))).toBe(false)
    })

    it('cannot re-include a file inside an ignored directory directly', () => {
      write('.gitignore', 'vendor/\n')
      write('vendor/autoload.php', '<?php')
      write('.gantryignore', '!vendor/autoload.php\n')

      stageReporting(true)

      expect(fs.existsSync(staged('vendor'))).toBe(false)
    })
  })

  it('always excludes .git even when a .gitignore negates it', () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), '!.git/\n')
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, '.git', 'HEAD'), 'ref')

    stage(true)

    expect(fs.existsSync(staged('.git'))).toBe(false)
  })

  it('excludes a .git file, as used by submodules and worktrees', () => {
    fs.mkdirSync(path.join(projectDir, 'vendor', 'lib'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, '.git'), 'gitdir: /home/dev/repo/.git/worktrees/x\n')
    fs.writeFileSync(
      path.join(projectDir, 'vendor', 'lib', '.git'),
      'gitdir: ../../.git/modules/lib\n'
    )

    stage(true)

    expect(fs.existsSync(staged('.git'))).toBe(false)
    expect(fs.existsSync(staged('vendor/lib/.git'))).toBe(false)
  })
})

function spawnFailingWith(outcome: { code?: number; stderr?: string; error?: Error }) {
  mockSpawn.mockImplementationOnce(() => {
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough }
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    setImmediate(() => {
      if (outcome.error) {
        child.emit('error', outcome.error)
        return
      }
      if (outcome.stderr) child.stderr.emit('data', Buffer.from(outcome.stderr))
      child.emit('close', outcome.code ?? 1)
    })
    return child as unknown as ChildProcess
  })
}

describe('local-build commands', () => {
  it('runs every command in order through a shell and records them', async () => {
    const result = await executeCliTask(
      localBuild({ buildCommands: ['npm ci', 'npm run build'] }),
      context()
    )

    expect(spawnCalls.map((call) => [call.command, call.shell])).toEqual([
      ['npm ci', true],
      ['npm run build', true],
    ])
    expect(result).toEqual({
      outputs: {
        localBuild: { serviceName: 'api', success: true, buildCommands: 'npm ci && npm run build' },
      },
    })
  })

  it("runs each command with the build env over the machine's environment", async () => {
    vi.stubEnv('NODE_AUTH_TOKEN', 'ghp_machine')
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_machine')

    await executeCliTask(
      localBuild({
        buildCommands: ['npm run build'],
        buildEnv: [{ name: 'NEXT_PUBLIC_POSTHOG_KEY', value: 'phc_production' }],
      }),
      context()
    )

    const env = (mockSpawn.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env
    expect(env.NEXT_PUBLIC_POSTHOG_KEY).toBe('phc_production')
    expect(env.NODE_AUTH_TOKEN).toBe('ghp_machine')
    vi.unstubAllEnvs()
  })

  describe('with build secrets', () => {
    const CMS_KEY = 'cms_live_7Hq2Zp4Vx9Lm3Rt8'
    const NPM_TOKEN = 'npm_Q8wE3rT6yU1iO4pA'
    const store = new Map([['cms', { API_KEY: CMS_KEY }]])
    const buildSecrets = [
      { name: 'CMS_API_KEY', env: null, ref: 'cms:API_KEY', insecure: null },
      { name: 'NPM_TOKEN', env: 'CI_NPM_TOKEN', ref: null, insecure: null },
      { name: 'SENTRY_DSN', env: null, ref: null, insecure: 'https://k3y@o12.ingest.sentry.io/41' },
    ]

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('sets each secret by name in the build commands environment', async () => {
      vi.stubEnv('CI_NPM_TOKEN', NPM_TOKEN)

      await executeCliTask(
        localBuild({ buildCommands: ['npm run build'], buildSecrets }),
        context({ secretStore: store })
      )

      const env = (mockSpawn.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env
      expect(env.CMS_API_KEY).toBe(CMS_KEY)
      expect(env.NPM_TOKEN).toBe(NPM_TOKEN)
      expect(env.SENTRY_DSN).toBe('https://k3y@o12.ingest.sentry.io/41')
      expect(spawnCalls.map((call) => call.command)).toEqual(['npm run build'])
    })

    it('leaves out a secret whose variable is unset', async () => {
      vi.stubEnv('CI_NPM_TOKEN', undefined)

      await executeCliTask(
        localBuild({ buildCommands: ['npm ci'], buildSecrets: [buildSecrets[1]] }),
        context()
      )

      const env = (mockSpawn.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env
      expect(env.NPM_TOKEN).toBeUndefined()
    })

    it('masks every secret value in a failing command output', async () => {
      vi.stubEnv('CI_NPM_TOKEN', NPM_TOKEN)
      spawnFailingWith({
        code: 1,
        stderr: `fetch failed: 401 for key=${CMS_KEY}\nnpm ERR! token ${NPM_TOKEN}\n`,
      })

      await expect(
        executeCliTask(
          localBuild({ buildCommands: ['npm run build'], buildSecrets }),
          context({ secretStore: store })
        )
      ).rejects.toThrow(
        new Error(
          'Build command failed with exit code 1\nCommand: npm run build\nDirectory: /stage\nOutput:\nfetch failed: 401 for key=***\nnpm ERR! token ***'
        )
      )
    })

    it('refuses a secret-store key the read secret does not hold', async () => {
      await expect(
        executeCliTask(
          localBuild({
            buildCommands: ['npm run build'],
            buildSecrets: [
              { name: 'CMS_API_KEY', env: null, ref: 'cms:WRONG_KEY', insecure: null },
            ],
          }),
          context({ secretStore: store })
        )
      ).rejects.toThrow('Build secret CMS_API_KEY: cms has no key WRONG_KEY.')
      expect(mockSpawn).not.toHaveBeenCalled()
    })
  })

  it('stops at the first failing command and reports its exit code and output', async () => {
    spawnFailingWith({ code: 2, stderr: 'Type error in app.ts\n' })

    await expect(
      executeCliTask(localBuild({ buildCommands: ['tsc', 'vite build'] }), context())
    ).rejects.toThrow(
      'Build command failed with exit code 2\nCommand: tsc\nDirectory: /stage\nOutput:\nType error in app.ts'
    )
    expect(mockSpawn).toHaveBeenCalledOnce()
  })

  it('omits the output section when the failing command wrote nothing to stderr', async () => {
    spawnFailingWith({ code: 1 })

    await expect(
      executeCliTask(localBuild({ buildCommands: ['false'] }), context())
    ).rejects.toThrow('Build command failed with exit code 1\nCommand: false\nDirectory: /stage')
  })

  it('reports a command that cannot start', async () => {
    spawnFailingWith({ error: new Error('spawn sh ENOENT') })

    await expect(
      executeCliTask(localBuild({ buildCommands: ['make'] }), context())
    ).rejects.toThrow('Build command failed to start: spawn sh ENOENT')
  })
})

describe('local-build without docker', () => {
  it('runs build commands in the working directory under staging and skips docker', async () => {
    const result = await executeCliTask(
      localBuild({ serviceName: 'web', buildCommands: ['npm run build'], workingDir: 'apps/web' }),
      context()
    )

    expect(mockSpawn).toHaveBeenCalledOnce()
    expect(mockSpawn).toHaveBeenCalledWith(
      'npm run build',
      [],
      expect.objectContaining({ cwd: path.join('/stage', 'apps/web'), shell: true })
    )
    expect(result).toEqual({
      outputs: {
        localBuild: { serviceName: 'web', success: true, buildCommands: 'npm run build' },
      },
    })
  })

  it.each([
    ['the named build name', 'api-docker', 'p9ue62-shop-api-docker:v3'],
    ['the service name when the named build name is empty', '', 'p9ue62-shop-web:v3'],
  ])('tags the image with the project prefix and %s', async (_label, namedBuildName, tag) => {
    const result = await executeCliTask(
      localBuild({
        serviceName: 'web',
        dockerfile: 'Dockerfile',
        architecture: 'arm64',
        namedBuildName,
      }),
      context()
    )

    expect(result.outputs.localBuild?.localImageTag).toBe(tag)
    expect(spawnCalls[0].args).toContain(tag)
  })
})

describe('object-upload task flow', () => {
  let root: string
  let fetchMock: ReturnType<typeof vi.fn<(url: string) => Promise<unknown>>>

  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), content)
  }

  const presigned = (p: string) => ({
    path: p,
    key: `site/${p}`,
    url: `https://bucket.s3.amazonaws.com/site/${p}`,
    contentType: 'text/plain',
  })

  const awaitingCli = (store: ReturnType<typeof presigned>[]) => ({
    id: 'step-1',
    status: 'AWAITING_CLI',
    cliInputs: { __typename: 'ObjectUploadCliInputs', uploadUrls: { store } },
  })

  const upload = (inputs: Partial<ObjectUploadInputs> = {}, overrides: Partial<TaskContext> = {}) =>
    executeCliTask(objectUpload(inputs), context({ stagingDir: root, ...overrides }))

  function stepResponses(...steps: unknown[]) {
    mockGraphqlRequest.mockImplementation((query: string) => {
      if (query.includes('SubmitManifest')) {
        return Promise.resolve({ submitManifest: { success: true } })
      }
      return Promise.resolve({ deploymentStep: steps.length > 1 ? steps.shift() : steps[0] })
    })
  }

  function submittedManifest() {
    const call = mockGraphqlRequest.mock.calls.find(([query]) => query.includes('SubmitManifest'))
    return (call?.[1] as { input: { files: { path: string }[]; force: boolean; delete: boolean } })
      .input
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gantry-s3-flow-'))
    write('dist/index.html', '<html></html>')
    write('dist/app.js', 'js')
    write('dist/app.js.map', 'map')
    mockGraphqlRequest.mockReset()
    fetchMock = vi.fn((_url: string) =>
      Promise.resolve<unknown>({ ok: true, status: 200, statusText: 'OK' })
    )
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('requires a step id', async () => {
    await expect(upload({ stepId: '' })).rejects.toThrow(
      'stepId is required for object-upload task'
    )
  })

  it('filters the manifest by include and exclude globs and forwards force/delete', async () => {
    stepResponses(awaitingCli([presigned('app.js')]))

    const result = await upload(
      { includePatterns: ['*.js', '*.map'], excludePatterns: ['**/*.map'] },
      { force: true, delete: true }
    )

    const input = submittedManifest()
    expect(input.files.map((file) => file.path)).toEqual(['app.js'])
    expect(input.force).toBe(true)
    expect(input.delete).toBe(true)
    expect(result).toEqual({
      outputs: { objectUpload: { uploadedFiles: 1, totalSize: 2, success: true } },
      fileResults: [
        {
          path: 'app.js',
          hash: crypto.createHash('md5').update('js').digest('hex'),
          success: true,
        },
      ],
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://bucket.s3.amazonaws.com/site/app.js',
      expect.objectContaining({ method: 'PUT', headers: { 'Content-Type': 'text/plain' } })
    )
  })

  it('returns without calling the API when every file is filtered out', async () => {
    const result = await upload({ excludePatterns: ['**'] })

    expect(result).toEqual({
      outputs: { objectUpload: { uploadedFiles: 0, totalSize: 0, success: true } },
      fileResults: [],
    })
    expect(mockGraphqlRequest).not.toHaveBeenCalled()
  })

  it('uploads nothing when every file is reported unchanged', async () => {
    stepResponses(awaitingCli([]))

    const result = await upload()

    expect(result).toMatchObject({
      outputs: { objectUpload: { uploadedFiles: 0 } },
      fileResults: [],
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a step that is not an object upload', async () => {
    stepResponses({
      id: 'step-1',
      status: 'AWAITING_CLI',
      cliInputs: { __typename: 'ContainerPushCliInputs' },
    })

    await expect(upload()).rejects.toThrow('Step is not an object upload')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fails with the server message when the manifest is refused', async () => {
    mockGraphqlRequest.mockResolvedValueOnce({
      submitManifest: { success: false, message: 'Step is not awaiting upload.' },
    })

    await expect(upload()).rejects.toThrow('Step is not awaiting upload.')
  })

  it('falls back to a generic message when a refusal carries none', async () => {
    mockGraphqlRequest.mockResolvedValueOnce({ submitManifest: { success: false, message: '' } })

    await expect(upload()).rejects.toThrow('Failed to submit manifest')
  })

  it('fails when the step disappears while polling', async () => {
    stepResponses(null)

    await expect(upload()).rejects.toThrow('Step not found')
  })

  it('fails when the step fails while generating URLs', async () => {
    stepResponses({ id: 'step-1', status: 'FAILED', cliInputs: null })

    await expect(upload()).rejects.toThrow('Step failed while generating upload URLs')
  })

  it('keeps polling until the URLs are ready', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    stepResponses(
      { id: 'step-1', status: 'RUNNING', cliInputs: null },
      awaitingCli([presigned('index.html')])
    )

    const result = upload()
    await vi.advanceTimersByTimeAsync(2000)

    await expect(result).resolves.toMatchObject({ outputs: { objectUpload: { uploadedFiles: 1 } } })
  })

  it('gives up after the polling budget is spent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    stepResponses({ id: 'step-1', status: 'RUNNING', cliInputs: null })

    const result = upload()
    const settled = expect(result).rejects.toThrow('Timed out waiting for upload URLs')
    await vi.advanceTimersByTimeAsync(60 * 2000)

    await settled
    expect(mockGraphqlRequest).toHaveBeenCalledTimes(61)
  })

  it('reports every failed upload together, after attempting them all', async () => {
    stepResponses(awaitingCli([presigned('index.html'), presigned('app.js')]))
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('index.html')
          ? { ok: false, status: 403, statusText: 'Forbidden' }
          : { ok: true, status: 200, statusText: 'OK' }
      )
    )

    await expect(upload()).rejects.toThrow('Failed to upload 1 files:\nindex.html: 403 Forbidden')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('reports a network error from an upload', async () => {
    stepResponses(awaitingCli([presigned('index.html')]))
    fetchMock.mockRejectedValue('socket hang up')

    await expect(upload()).rejects.toThrow('Failed to upload 1 files:\nsocket hang up')
  })

  describe('copying a build from another cloud account', () => {
    const source = {
      bucketName: 'shop-site-staging-k3x9qa',
      region: 'us-east-1',
      keyPrefix: 'Qm4tX9',
      aws: sourceCredentials,
    }
    const objects: Record<string, string> = {
      'Qm4tX9/index.html': '<html>staging build</html>',
      'Qm4tX9/assets/app.js': 'console.log(12)',
    }

    beforeEach(() => {
      s3.clientConfigs.length = 0
      s3.send.mockReset().mockImplementation((command: S3Command) => {
        if ('Prefix' in command.input) {
          return Promise.resolve(
            command.input.ContinuationToken
              ? { Contents: [{ Key: 'Qm4tX9/assets/app.js' }] }
              : { Contents: [{ Key: 'Qm4tX9/index.html' }], NextContinuationToken: 'page-2' }
          )
        }
        return Promise.resolve(s3Object(objects[String(command.input.Key)]))
      })
    })

    it('downloads every page of the folder with the source credentials and uploads it here', async () => {
      stepResponses(awaitingCli([presigned('index.html'), presigned('assets/app.js')]))

      const result = await executeCliTask(objectUpload({ sourcePath: '.', source }), {
        cwd: '/srv/shop',
      })

      expect(s3.clientConfigs).toEqual([{ region: 'us-east-1', credentials: sourceCredentials }])
      expect(
        submittedManifest()
          .files.map((file) => file.path)
          .sort()
      ).toEqual(['assets/app.js', 'index.html'])
      expect(result.outputs.objectUpload).toEqual({
        uploadedFiles: 2,
        totalSize: '<html>staging build</html>'.length + 'console.log(12)'.length,
        success: true,
      })
    })

    it('removes the downloaded files once the upload finishes', async () => {
      stepResponses(awaitingCli([presigned('index.html'), presigned('assets/app.js')]))
      const before = fs
        .readdirSync(os.tmpdir())
        .filter((name) => name.startsWith('gantry-promote-'))

      await executeCliTask(objectUpload({ sourcePath: '.', source }), { cwd: '/srv/shop' })

      const after = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('gantry-promote-'))
      expect(after).toEqual(before)
    })

    it('refuses an object key that climbs out of the folder', async () => {
      s3.send.mockImplementation((command: S3Command) =>
        Promise.resolve(
          'Prefix' in command.input
            ? { Contents: [{ Key: 'Qm4tX9/../../.ssh/authorized_keys' }] }
            : s3Object('ssh-ed25519 AAAA')
        )
      )

      await expect(
        executeCliTask(objectUpload({ sourcePath: '.', source }), { cwd: '/srv/shop' })
      ).rejects.toThrow('Qm4tX9/../../.ssh/authorized_keys resolves outside the download folder')
      expect(mockGraphqlRequest).not.toHaveBeenCalled()
    })

    it('fails when the folder holds no files', async () => {
      s3.send.mockResolvedValue({ Contents: [] })

      await expect(
        executeCliTask(objectUpload({ sourcePath: '.', source }), { cwd: '/srv/shop' })
      ).rejects.toThrow('No files under shop-site-staging-k3x9qa/Qm4tX9/ to copy')
    })

    it('needs the project files when there is nothing to copy', async () => {
      await expect(executeCliTask(objectUpload(), { cwd: '/srv/shop' })).rejects.toThrow(
        "This step needs the project files, and a lift of an existing build doesn't stage them"
      )
    })
  })
})

describe('artifact-upload task flow', () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gantry-artifact-flow-'))
    fs.mkdirSync(path.join(root, 'build', 'static'), { recursive: true })
    fs.writeFileSync(path.join(root, 'build', 'handler.js'), 'exports.handler = () => 1')
    fs.writeFileSync(path.join(root, 'build', 'static', 'huge-image.png'), 'png')
    s3.clientConfigs.length = 0
    s3.send.mockReset().mockResolvedValue({})
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('zips the source directory without excluded files and puts it with the session credentials', async () => {
    const result = await executeCliTask(
      artifactUpload({ packageSourcePath: 'build', excludePatterns: ['static/**'] }),
      context({ stagingDir: root })
    )

    expect(s3.clientConfigs).toEqual([
      {
        region: 'us-east-1',
        credentials: { accessKeyId: 'AKIA', secretAccessKey: 'secret', sessionToken: 'token' },
      },
    ])
    const command = s3.send.mock.calls[0][0] as {
      input: { Bucket: string; Key: string; Body: Buffer; ContentType: string }
    }
    expect(command.input).toMatchObject({
      Bucket: 'artifacts',
      Key: 'svc/v3.zip',
      ContentType: 'application/zip',
    })
    const zip = command.input.Body
    expect(zip.subarray(0, 2).toString()).toBe('PK')
    expect(zip.includes('handler.js')).toBe(true)
    expect(zip.includes('huge-image.png')).toBe(false)
    expect(result).toEqual({
      outputs: {
        artifactUpload: {
          bucketName: 'artifacts',
          objectKey: 'svc/v3.zip',
          zipSize: zip.length,
          success: true,
        },
      },
    })
  })

  it('zips the whole staging directory when the source path is empty', async () => {
    await executeCliTask(
      artifactUpload({ packageSourcePath: '' }),
      context({ stagingDir: path.join(root, 'build') })
    )

    const zip = (s3.send.mock.calls[0][0] as { input: { Body: Buffer } }).input.Body
    expect(zip.includes('static/huge-image.png')).toBe(true)
  })

  it('refuses an artifact larger than the limit the server sends', async () => {
    await expect(
      executeCliTask(
        artifactUpload({ packageSourcePath: 'build', maxArtifactBytes: 10 }),
        context({ stagingDir: root })
      )
    ).rejects.toThrow(/exceeds the 0 MB limit/)
    expect(s3.send).not.toHaveBeenCalled()
  })

  it('refuses a cloud the CLI cannot upload to yet', async () => {
    await expect(
      executeCliTask(artifactUpload({ provider: 'gcp' }), context({ stagingDir: root }))
    ).rejects.toThrow('The artifact upload configuration is not valid.')
    expect(s3.send).not.toHaveBeenCalled()
  })

  it('requires AWS credentials for an AWS upload', async () => {
    await expect(
      executeCliTask(artifactUpload({ aws: null }), context({ stagingDir: root }))
    ).rejects.toThrow('AWS credentials are required to upload the deployment artifact')
    expect(s3.send).not.toHaveBeenCalled()
  })

  describe('copying a build from another cloud account', () => {
    const source = {
      bucketName: 'shop-api-artifacts-use1-k3x9qa',
      objectKey: 'api/v12/artifact.zip',
      region: 'us-east-1',
      aws: sourceCredentials,
    }

    it('downloads the zip with the source credentials and puts it unchanged with the target ones', async () => {
      s3.send.mockResolvedValueOnce(s3Object('PK zip built for staging')).mockResolvedValueOnce({})

      const result = await executeCliTask(
        artifactUpload({ packageSourcePath: null, objectKey: 'api/v12/artifact.zip', source }),
        { cwd: '/srv/shop' }
      )

      expect(s3.clientConfigs).toEqual([
        { region: 'us-east-1', credentials: sourceCredentials },
        {
          region: 'us-east-1',
          credentials: { accessKeyId: 'AKIA', secretAccessKey: 'secret', sessionToken: 'token' },
        },
      ])
      const [[download], [put]] = s3.send.mock.calls as [[S3Command], [S3Command]]
      expect(download.input).toEqual({
        Bucket: 'shop-api-artifacts-use1-k3x9qa',
        Key: 'api/v12/artifact.zip',
      })
      expect(put.input).toMatchObject({ Bucket: 'artifacts', Key: 'api/v12/artifact.zip' })
      expect(String(put.input.Body)).toBe('PK zip built for staging')
      expect(result.outputs.artifactUpload?.zipSize).toBe('PK zip built for staging'.length)
    })

    it('refuses a source in a cloud the CLI cannot copy from yet', async () => {
      await expect(
        executeCliTask(
          artifactUpload({ packageSourcePath: null, source: { ...source, aws: null } }),
          {
            cwd: '/srv/shop',
          }
        )
      ).rejects.toThrow('The build copy configuration is not valid.')
      expect(s3.send).not.toHaveBeenCalled()
    })

    it('needs the project files when there is nothing to copy', async () => {
      await expect(executeCliTask(artifactUpload(), { cwd: '/srv/shop' })).rejects.toThrow(
        "This step needs the project files, and a lift of an existing build doesn't stage them"
      )
    })
  })
})

describe('container-push from a build in another region or cloud account', () => {
  const source = {
    imageUri:
      '210987654321.dkr.ecr.eu-west-1.amazonaws.com/shop-web-q7m2pd@sha256:4f1c9e0b7a2d3e8f9c1b6a5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f',
    registryEndpoint: 'https://210987654321.dkr.ecr.eu-west-1.amazonaws.com',
    registryUsername: 'AWS',
    registryPassword: 'source-pull-password',
  }
  const target = {
    imageUri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/shop-web-k3x9qa:v12',
    registryEndpoint: 'https://123456789012.dkr.ecr.us-east-1.amazonaws.com',
    registryUsername: 'AWS',
    registryPassword: 'target-push-password',
  }

  it('pulls the image by digest from the source registry and pushes it under the build tag', async () => {
    const result = await executeCliTask(containerPush({ ...target, localImageTag: null, source }), {
      cwd: '/srv/shop',
    })

    expect(spawnCalls.map((call) => [call.args, call.stdin])).toEqual([
      [
        ['login', '--username=AWS', '--password-stdin', source.registryEndpoint],
        'source-pull-password',
      ],
      [['pull', source.imageUri], ''],
      [
        ['login', '--username=AWS', '--password-stdin', target.registryEndpoint],
        'target-push-password',
      ],
      [['tag', source.imageUri, target.imageUri], ''],
      [['push', target.imageUri], ''],
    ])
    expect(result.outputs.containerPush).toEqual({
      imageUri: target.imageUri,
      localImageTag: source.imageUri,
      success: true,
    })
  })

  it('pulls nothing without a source registry password', async () => {
    await expect(
      executeCliTask(
        containerPush({
          ...target,
          localImageTag: null,
          source: { ...source, registryPassword: null },
        }),
        { cwd: '/srv/shop' }
      )
    ).rejects.toThrow('Registry credentials are required for container-push task')
    expect(spawnCalls).toEqual([])
  })

  it('pushes no local image during a promote', async () => {
    await expect(executeCliTask(containerPush(target), { cwd: '/srv/shop' })).rejects.toThrow(
      "This step needs the project files, and a lift of an existing build doesn't stage them"
    )
    expect(spawnCalls).toEqual([])
  })
})

describe('removeStagingDir', () => {
  it('removes the staging directory and tolerates it being absent', () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gantry-remove-staging-'))
    try {
      cleanStagingDir(projectDir)
      fs.writeFileSync(path.join(getStagingDirPath(projectDir), 'file'), 'x')

      removeStagingDir(projectDir)
      expect(fs.existsSync(getStagingDirPath(projectDir))).toBe(false)

      expect(() => {
        removeStagingDir(projectDir)
      }).not.toThrow()
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true })
    }
  })
})
