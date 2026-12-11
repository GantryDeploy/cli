import { spawn } from 'child_process'

export interface RunDockerOptions {
  cwd: string
  input?: string
  /** Values of the build's secrets, masked in the error output at any length. */
  secretValues?: string[]
  /** Set over this process's environment for docker only, such as the variables `--secret` reads. */
  env?: Record<string, string>
}

export interface DockerBuildArgsOptions {
  tag: string
  dockerfile: string
  architecture: string
  target?: string
  buildArgs?: Record<string, string>
  secrets?: Record<string, { env: string }>
  context?: string
}

const DOCKER_PLATFORMS = new Map([
  ['arm64', 'linux/arm64'],
  ['x86_64', 'linux/amd64'],
])

const STDERR_TAIL_CHARS = 4000
const REDACTED = '***'
// Short values such as "1" or "true" would shred unrelated output if masked.
const MIN_MASKED_VALUE_LENGTH = 4

const BUILD_ARG_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

// Docker reference grammar (github.com/distribution/reference), minus IPv6 hosts.
const DOMAIN_COMPONENT = '(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])'
const DOMAIN = `${DOMAIN_COMPONENT}(?:\\.${DOMAIN_COMPONENT})*(?::[0-9]+)?`
const PATH_COMPONENT = '[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*'
const NAME = `(?:${DOMAIN}/)?${PATH_COMPONENT}(?:/${PATH_COMPONENT})*`
const TAG = '[\\w][\\w.-]{0,127}'
const DIGEST = '[A-Za-z][A-Za-z0-9]*(?:[-_+.][A-Za-z][A-Za-z0-9]*)*:[0-9a-fA-F]{32,}'
const IMAGE_REFERENCE = new RegExp(`^(${NAME})(?::${TAG})?(?:@${DIGEST})?$`)
const MAX_NAME_LENGTH = 255

const BUILD_TARGET = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
// Gantry's supported subset of Docker's secret id grammar, safe inside `id=…,env=…`.
const BUILD_SECRET_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

export function isValidImageReference(reference: string): boolean {
  const match = IMAGE_REFERENCE.exec(reference)
  return match !== null && match[1].length <= MAX_NAME_LENGTH
}

export function assertValidImageReference(reference: string, label: string): void {
  if (!isValidImageReference(reference)) {
    throw new Error(`Invalid ${label} "${reference}": not a valid Docker image reference`)
  }
}

export function assertValidBuildArgKey(key: string): void {
  if (!BUILD_ARG_KEY.test(key)) {
    throw new Error(`Invalid Docker build arg name "${key}": must match ${BUILD_ARG_KEY.source}`)
  }
}

export function assertValidRegistryEndpoint(endpoint: string): void {
  let host: string
  try {
    host = new URL(endpoint.includes('://') ? endpoint : `https://${endpoint}`).host
  } catch {
    throw new Error('Invalid container registry endpoint')
  }
  if (!host || endpoint.startsWith('-') || /\s/.test(endpoint)) {
    throw new Error('Invalid container registry endpoint')
  }
}

export function buildDockerBuildArgs({
  tag,
  dockerfile,
  architecture,
  target,
  buildArgs,
  secrets,
  context = '.',
}: DockerBuildArgsOptions): string[] {
  assertValidImageReference(tag, 'image tag')
  if (!dockerfile) {
    throw new Error('A Dockerfile path is required for a Docker build')
  }
  const platform = DOCKER_PLATFORMS.get(architecture)
  if (!platform) {
    throw new Error(`Unsupported CPU architecture "${architecture}" for a Docker build`)
  }

  const args = ['build', '-t', tag, '-f', dockerfile, '--platform', platform]

  if (target) {
    if (!BUILD_TARGET.test(target)) {
      throw new Error(`Invalid Docker build target "${target}"`)
    }
    args.push('--target', target)
  }

  for (const [key, value] of Object.entries(buildArgs ?? {})) {
    assertValidBuildArgKey(key)
    args.push('--build-arg', `${key}=${value}`)
  }

  for (const [id, { env }] of Object.entries(secrets ?? {})) {
    if (!BUILD_SECRET_ID.test(id)) {
      throw new Error(
        `Invalid Docker build secret id "${id}": must match ${BUILD_SECRET_ID.source}`
      )
    }
    if (!BUILD_ARG_KEY.test(env)) {
      throw new Error(
        `Invalid environment variable name "${env}" for build secret "${id}": must match ${BUILD_ARG_KEY.source}`
      )
    }
    args.push('--secret', `id=${id},env=${env}`)
  }

  args.push(context)
  return args
}

export function redactDockerArgs(args: string[]): string[] {
  return args.map((arg, i) => {
    if (i > 0 && args[i - 1] === '--build-arg') {
      const eq = arg.indexOf('=')
      return eq === -1 ? arg : `${arg.slice(0, eq + 1)}${REDACTED}`
    }
    return arg
  })
}

function buildArgValues(args: string[]): string[] {
  return args.flatMap((arg, i) => {
    if (i === 0 || args[i - 1] !== '--build-arg') return []
    const eq = arg.indexOf('=')
    return eq === -1 ? [] : [arg.slice(eq + 1)]
  })
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Masks each exact occurrence of a secret value, including inside a longer string, then keeps the
 * output's tail. This guards against accidental disclosure only: a transformed value (base64,
 * URL-encoded) or one the build's own output splits across lines still shows, so a build must
 * never print a secret. Longest values go first in the alternation, so a short value inside a
 * longer secret cannot mask part of it and leave the rest showing.
 */
export function maskSecretOutput(output: string, secretValues: string[]): string {
  const values = new Set(secretValues.filter((value) => value.length > 0))
  let masked = output
  if (values.size > 0) {
    const pattern = [...values]
      .sort((a, b) => b.length - a.length)
      .map(escapeRegExp)
      .join('|')
    masked = masked.replace(new RegExp(pattern, 'g'), REDACTED)
  }
  masked = masked.trim()
  return masked.length > STDERR_TAIL_CHARS ? masked.slice(-STDERR_TAIL_CHARS) : masked
}

function sanitizeStderr(stderr: string, args: string[], secretValues: string[]): string {
  return maskSecretOutput(stderr, [
    ...buildArgValues(args).filter((value) => value.length >= MIN_MASKED_VALUE_LENGTH),
    ...secretValues,
  ])
}

/**
 * Run the docker CLI without a shell. Errors never carry `input` (it is how
 * secrets such as registry passwords are passed) and mask build-arg and secret values.
 */
export function runDocker(
  args: string[],
  { cwd, input, secretValues = [], env }: RunDockerOptions
): Promise<void> {
  const command = ['docker', ...redactDockerArgs(args)].join(' ')

  return new Promise((resolve, reject) => {
    const stderrChunks: Buffer[] = []
    const child = spawn('docker', args, {
      cwd,
      stdio: 'pipe',
      shell: false,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    })

    child.stdout.on('data', () => {
      // intentionally empty: drain stdout to prevent backpressure
    })
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

    child.on('error', (error: NodeJS.ErrnoException) => {
      const reason = error.code === 'ENOENT' ? 'docker was not found on PATH' : 'failed to start'
      reject(new Error(`Docker command failed: ${reason}\nCommand: ${command}\nDirectory: ${cwd}`))
    })

    child.on('close', (code) => {
      if (code === 0) {
        resolve()
        return
      }
      const details = [
        `Docker command failed with exit code ${String(code)}`,
        `Command: ${command}`,
        `Directory: ${cwd}`,
      ]
      // With stdin in play the output could echo the secret back, so it is dropped.
      if (input === undefined) {
        const stderr = sanitizeStderr(Buffer.concat(stderrChunks).toString(), args, secretValues)
        if (stderr) details.push(`Output:\n${stderr}`)
      }
      reject(new Error(details.join('\n')))
    })

    child.stdin.on('error', () => {
      // EPIPE when docker exits before reading stdin; the close handler reports it
    })
    child.stdin.end(input)
  })
}
