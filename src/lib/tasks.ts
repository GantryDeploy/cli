import { spawn } from 'child_process'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { ZipArchive } from 'archiver'
import ignore from 'ignore'
import { minimatch } from 'minimatch'

import type {
  ArtifactUploadCliOutputsInput,
  ClaimStepMutation,
  CliTaskOutputsInput,
  ContainerPushCliOutputsInput,
  FileManifestItem,
  GetStepForUploadQuery,
  GetStepForUploadQueryVariables,
  LocalBuildCliOutputsInput,
  ObjectUploadCliOutputsInput,
  SubmitManifestMutation,
  SubmitManifestMutationVariables,
} from '../generated/graphql'

import { buildSecretValue, emptySecretStore, sourceOfBuildSecret } from './build-secrets'
import type { SecretStoreValues } from './build-secrets'
import { graphqlRequest } from './client'
import {
  assertValidImageReference,
  assertValidRegistryEndpoint,
  buildDockerBuildArgs,
  maskSecretOutput,
  runDocker,
} from './exec'

export type CliInputs = NonNullable<
  NonNullable<ClaimStepMutation['claimStep']['step']>['cliInputs']
>

type InputsOf<T extends CliInputs['__typename']> = Extract<CliInputs, { __typename: T }>

export type LocalBuildInputs = InputsOf<'LocalBuildCliInputs'>
export type ObjectUploadInputs = InputsOf<'ObjectUploadCliInputs'>
export type ContainerPushInputs = InputsOf<'ContainerPushCliInputs'>
export type ArtifactUploadInputs = InputsOf<'ArtifactUploadCliInputs'>

type PresignedUpload = NonNullable<
  Extract<
    NonNullable<NonNullable<GetStepForUploadQuery['deploymentStep']>['cliInputs']>,
    { __typename: 'ObjectUploadCliInputs' }
  >['uploadUrls']
>['store'][number]

export interface TaskContext {
  /** The staged project files. A lift of an existing build has none: it only copies builds that already exist. */
  stagingDir?: string
  cwd: string
  force?: boolean
  delete?: boolean
  /** Secret-store values read for this lift's build secrets. Absent when the lift reads none. */
  secretStore?: SecretStoreValues
}

export interface TaskResult {
  outputs: CliTaskOutputsInput
  fileResults?: FileUploadResult[]
}

function requireStagingDir(context: TaskContext): string {
  if (context.stagingDir === undefined) {
    throw new Error(
      "This step needs the project files, and a lift of an existing build doesn't stage them"
    )
  }
  return context.stagingDir
}

export async function executeCliTask(inputs: CliInputs, context: TaskContext): Promise<TaskResult> {
  switch (inputs.__typename) {
    case 'LocalBuildCliInputs':
      return {
        outputs: {
          localBuild: await executeLocalBuild(
            inputs,
            requireStagingDir(context),
            context.secretStore ?? emptySecretStore()
          ),
        },
      }
    case 'ObjectUploadCliInputs': {
      const { fileResults, outputs } = await executeObjectUpload(inputs, context)
      return { outputs: { objectUpload: outputs }, fileResults }
    }
    case 'ContainerPushCliInputs':
      if (!inputs.source) requireStagingDir(context)
      return { outputs: { containerPush: await executeContainerPush(inputs, context.cwd) } }
    case 'ArtifactUploadCliInputs':
      return {
        outputs: { artifactUpload: await executeArtifactUpload(inputs, context) },
      }
    default: {
      const unhandled: never = inputs
      throw new Error(`Unknown CLI task: ${String(unhandled)}`)
    }
  }
}

function runBuildCommand(
  dir: string,
  command: string,
  buildEnv: Record<string, string>,
  secretEnv: Record<string, string>
): Promise<void> {
  const secretValues = Object.values(secretEnv)
  return new Promise((resolve, reject) => {
    const stderrChunks: Buffer[] = []
    const child = spawn(command, [], {
      cwd: dir,
      stdio: 'pipe',
      shell: true,
      env: { ...process.env, ...buildEnv, ...secretEnv },
    })

    child.stdout.on('data', () => {
      // intentionally empty: drain stdout to prevent backpressure
    })
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

    child.on('error', (error) => {
      reject(
        new Error(
          `Build command failed to start: ${error.message}\nCommand: ${command}\nDirectory: ${dir}`
        )
      )
    })

    child.on('close', (code) => {
      if (code !== 0) {
        const stderr = maskSecretOutput(Buffer.concat(stderrChunks).toString(), secretValues)
        const details = [
          `Build command failed with exit code ${String(code)}`,
          `Command: ${command}`,
          `Directory: ${dir}`,
        ]
        if (stderr) details.push(`Output:\n${stderr}`)
        reject(new Error(details.join('\n')))
        return
      }
      resolve()
    })
  })
}

/** The step's build secrets with a value on this machine, by variable name. */
function buildSecretEnv(
  inputs: LocalBuildInputs,
  store: SecretStoreValues
): Record<string, string> {
  return Object.fromEntries(
    (inputs.buildSecrets ?? []).flatMap((secret) => {
      const value = buildSecretValue(secret.name, sourceOfBuildSecret(secret), store)
      return value === undefined ? [] : [[secret.name, value]]
    })
  )
}

/** Runs the step's build commands, then the Docker build when the step names a Dockerfile. */
async function executeLocalBuild(
  inputs: LocalBuildInputs,
  stagingDir: string,
  secretStore: SecretStoreValues
): Promise<LocalBuildCliOutputsInput> {
  const {
    serviceName,
    buildCommands,
    dockerfile,
    workingDir,
    dockerTarget,
    namedBuildName,
    versionTag,
    projectId,
    projectSlug,
  } = inputs

  const outputs: LocalBuildCliOutputsInput = { serviceName, success: true }

  const buildDir = workingDir ? path.join(stagingDir, workingDir) : stagingDir

  if (buildCommands && buildCommands.length > 0) {
    const buildEnv = Object.fromEntries(
      (inputs.buildEnv ?? []).map(({ name, value }) => [name, value])
    )
    const secretEnv = buildSecretEnv(inputs, secretStore)
    for (const cmd of buildCommands) {
      await runBuildCommand(buildDir, cmd, buildEnv, secretEnv)
    }
    outputs.buildCommands = buildCommands.join(' && ')
  }

  if (dockerfile) {
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- an empty build name is invalid and should fall back to the service name
    const tagName = namedBuildName || serviceName
    const localTag = `${projectId}-${projectSlug}-${tagName}:${versionTag}`
    if (!inputs.architecture) {
      throw new Error(`The build step for ${serviceName} has no CPU architecture`)
    }
    const dockerArgs = buildDockerBuildArgs({
      tag: localTag,
      dockerfile,
      architecture: inputs.architecture,
      target: dockerTarget ?? undefined,
      buildArgs: inputs.buildArgs
        ? Object.fromEntries(inputs.buildArgs.map(({ name, value }) => [name, value]))
        : undefined,
    })

    await runDocker(dockerArgs, { cwd: buildDir })
    outputs.localImageTag = localTag
  }

  return outputs
}

interface FileUploadResult {
  path: string
  hash: string
  success: boolean
}

interface ObjectUploadResult {
  outputs: ObjectUploadCliOutputsInput
  fileResults: FileUploadResult[]
}

/** Uploads the staged site files, or a build's files downloaded from another cloud account. */
async function executeObjectUpload(
  inputs: ObjectUploadInputs,
  context: TaskContext
): Promise<ObjectUploadResult> {
  if (!inputs.source) return uploadObjects(inputs, requireStagingDir(context), context)

  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gantry-promote-'))
  try {
    await downloadFolder(inputs.source, downloadDir)
    return await uploadObjects({ ...inputs, sourcePath: '.' }, downloadDir, context)
  } finally {
    fs.rmSync(downloadDir, { recursive: true, force: true })
  }
}

type ObjectUploadSource = NonNullable<ObjectUploadInputs['source']>
type SourceCredentials = ObjectUploadSource['aws']

function requireSourceCredentials(credentials: SourceCredentials): NonNullable<SourceCredentials> {
  if (!credentials) {
    throw new Error('The build copy configuration is not valid.')
  }
  return credentials
}

async function readObject(client: S3Client, bucket: string, key: string): Promise<Buffer> {
  const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
  if (!result.Body) {
    throw new Error(`${bucket}/${key} has no content`)
  }
  return Buffer.from(await result.Body.transformToByteArray())
}

async function downloadFolder(source: ObjectUploadSource, dir: string): Promise<void> {
  const client = new S3Client({
    region: source.region,
    credentials: requireSourceCredentials(source.aws),
  })
  const prefix = `${source.keyPrefix}/`
  let downloaded = 0
  let continuationToken: string | undefined
  do {
    const page = await client.send(
      new ListObjectsV2Command({
        Bucket: source.bucketName,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      })
    )
    for (const object of page.Contents ?? []) {
      if (!object.Key || object.Key.endsWith('/')) continue
      const target = path.resolve(dir, object.Key.slice(prefix.length))
      if (!isWithin(target, dir)) {
        throw new Error(`${object.Key} resolves outside the download folder`)
      }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, await readObject(client, source.bucketName, object.Key))
      downloaded += 1
    }
    continuationToken = page.NextContinuationToken
  } while (continuationToken)

  if (downloaded === 0) {
    throw new Error(`No files under ${source.bucketName}/${prefix} to copy`)
  }
}

/**
 * Upload URLs arrive asynchronously after the manifest is submitted, so this polls
 * the step until it reaches `AWAITING_CLI` with `uploadUrls` set.
 */
async function uploadObjects(
  inputs: ObjectUploadInputs,
  baseDir: string,
  context: TaskContext
): Promise<ObjectUploadResult> {
  const { stepId, includePatterns, excludePatterns } = inputs
  const sourcePath = inputs.sourcePath || '.'
  const force = context.force ?? false
  const deleteStale = context.delete ?? false

  if (!stepId) {
    throw new Error('stepId is required for object-upload task')
  }

  const { rootReal, sourceDir: absoluteSourcePath } = resolveSourceDir(baseDir, sourcePath)

  let manifest = scanFilesWithHashes(absoluteSourcePath, rootReal)

  if (includePatterns && includePatterns.length > 0) {
    manifest = manifest.filter((file) =>
      includePatterns.some((pattern) => minimatch(file.path, pattern))
    )
  }
  if (excludePatterns && excludePatterns.length > 0) {
    manifest = manifest.filter((file) => !isPathExcluded(file.path, excludePatterns))
  }

  if (manifest.length === 0) {
    return { outputs: { uploadedFiles: 0, totalSize: 0, success: true }, fileResults: [] }
  }

  const submitResponse = await submitManifest(stepId, manifest, force, deleteStale)

  if (!submitResponse.submitManifest.success) {
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- an empty API message should fall back to the default text
    throw new Error(submitResponse.submitManifest.message || 'Failed to submit manifest')
  }

  const uploadUrls = await pollForUploadUrls(stepId)

  const hashByPath = new Map<string, string>()
  for (const file of manifest) {
    hashByPath.set(file.path, file.hash)
  }

  const fileResults: FileUploadResult[] = []
  let uploadedCount = 0
  let uploadedSize = 0
  if (uploadUrls.length > 0) {
    const uploadResults = await uploadFilesInParallelWithResults(
      absoluteSourcePath,
      rootReal,
      uploadUrls,
      hashByPath
    )
    uploadedCount = uploadResults.count
    uploadedSize = uploadResults.size
    fileResults.push(...uploadResults.fileResults)
  }

  return {
    outputs: { uploadedFiles: uploadedCount, totalSize: uploadedSize, success: true },
    fileResults,
  }
}

/** No ignore filtering here: the staging copy already applied `.gitignore`. */
function scanFilesWithHashes(sourcePath: string, rootReal: string): FileManifestItem[] {
  const files = getAllFiles(sourcePath, rootReal)
  const manifest: FileManifestItem[] = []

  for (const filePath of files) {
    const relativePath = path.relative(sourcePath, filePath).replace(/\\/g, '/')
    const hash = computeFileMd5(filePath)
    manifest.push({ path: relativePath, hash })
  }

  return manifest
}

function computeFileMd5(filePath: string): string {
  const content = fs.readFileSync(filePath)
  return crypto.createHash('md5').update(content).digest('hex')
}

async function submitManifest(
  stepId: string,
  files: FileManifestItem[],
  force = false,
  deleteStale = false
): Promise<SubmitManifestMutation> {
  const query = /* GraphQL */ `
    mutation SubmitManifest($input: SubmitManifestInput!) {
      submitManifest(input: $input) {
        success
        message
      }
    }
  `

  return graphqlRequest<SubmitManifestMutation, SubmitManifestMutationVariables>(query, {
    input: {
      stepId,
      files,
      force,
      delete: deleteStale,
    },
  })
}

async function pollForUploadUrls(
  stepId: string,
  maxAttempts = 60,
  intervalMs = 2000
): Promise<PresignedUpload[]> {
  const query = /* GraphQL */ `
    query GetStepForUpload($stepId: String!) {
      deploymentStep(id: $stepId) {
        id
        status
        cliInputs {
          __typename
          ... on ObjectUploadCliInputs {
            uploadUrls {
              store {
                path
                key
                url
                contentType
              }
            }
          }
        }
      }
    }
  `

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const response = await graphqlRequest<GetStepForUploadQuery, GetStepForUploadQueryVariables>(
      query,
      { stepId }
    )

    const step = response.deploymentStep

    if (!step) {
      throw new Error('Step not found')
    }

    if (step.cliInputs && step.cliInputs.__typename !== 'ObjectUploadCliInputs') {
      throw new Error('Step is not an object upload')
    }

    if (step.status === 'AWAITING_CLI' && step.cliInputs?.uploadUrls) {
      return step.cliInputs.uploadUrls.store
    }

    if (step.status === 'FAILED') {
      throw new Error('Step failed while generating upload URLs')
    }

    if (attempt < maxAttempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs))
    }
  }

  throw new Error('Timed out waiting for upload URLs')
}

async function uploadFilesInParallelWithResults(
  sourcePath: string,
  rootReal: string,
  uploads: PresignedUpload[],
  hashByPath: Map<string, string>,
  concurrency = 10
): Promise<{ count: number; size: number; fileResults: FileUploadResult[] }> {
  let count = 0
  let size = 0
  const fileResults: FileUploadResult[] = []
  const errors: string[] = []

  const validated = uploads.map((upload) =>
    validateUpload(upload, sourcePath, rootReal, hashByPath)
  )

  for (let i = 0; i < validated.length; i += concurrency) {
    const batch = validated.slice(i, i + concurrency)
    const results = await Promise.allSettled(
      batch.map(async ({ upload, realPath }) => {
        const content = readRegularFile(realPath, upload.path)

        const response = await fetch(upload.url, {
          method: 'PUT',
          body: content,
          headers: {
            'Content-Type': upload.contentType,
          },
        })

        if (!response.ok) {
          throw new Error(`${upload.path}: ${String(response.status)} ${response.statusText}`)
        }

        return { path: upload.path, size: content.length }
      })
    )

    for (let j = 0; j < results.length; j++) {
      const result = results[j]
      const { upload, hash } = batch[j]

      if (result.status === 'fulfilled') {
        count++
        size += result.value.size
        fileResults.push({ path: upload.path, hash, success: true })
      } else {
        const reason: unknown = result.reason
        errors.push(reason instanceof Error ? reason.message : String(reason))
        fileResults.push({ path: upload.path, hash, success: false })
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Failed to upload ${String(errors.length)} files:\n${errors.join('\n')}`)
  }

  return { count, size, fileResults }
}

/**
 * Retags the image the local-build step produced (e.g. `p9ue62-my-api-api-docker:v3`), or a
 * build's image pulled from another region or cloud account, and pushes it to the registry.
 */
async function executeContainerPush(
  inputs: ContainerPushInputs,
  cwd: string
): Promise<ContainerPushCliOutputsInput> {
  const { imageUri, source } = inputs

  if (!imageUri) {
    throw new Error('imageUri is required for container-push task')
  }
  assertValidImageReference(imageUri, 'image URI')

  let localImageTag: string
  if (source) {
    assertValidImageReference(source.imageUri, 'source image')
    await registryLogin(source, cwd)
    await runDocker(['pull', source.imageUri], { cwd })
    localImageTag = source.imageUri
  } else {
    if (!inputs.localImageTag) {
      throw new Error('localImageTag is required for container-push task')
    }
    assertValidImageReference(inputs.localImageTag, 'local image tag')
    localImageTag = inputs.localImageTag
  }

  await registryLogin(inputs, cwd)
  await runDocker(['tag', localImageTag, imageUri], { cwd })
  await runDocker(['push', imageUri], { cwd })

  return {
    imageUri,
    localImageTag,
    success: true,
  }
}

async function registryLogin(
  registry: Pick<ContainerPushInputs, 'registryEndpoint' | 'registryUsername' | 'registryPassword'>,
  cwd: string
): Promise<void> {
  if (!registry.registryPassword) {
    throw new Error('Registry credentials are required for container-push task')
  }
  assertValidRegistryEndpoint(registry.registryEndpoint)
  await runDocker(
    [
      'login',
      `--username=${registry.registryUsername}`,
      '--password-stdin',
      registry.registryEndpoint,
    ],
    { cwd, input: registry.registryPassword }
  )
}

export function assertArtifactFits(
  artifactBytes: number,
  maxArtifactBytes: number,
  sourcePath: string
): void {
  if (artifactBytes <= maxArtifactBytes) return

  const actualMb = (artifactBytes / 1024 / 1024).toFixed(1)
  const limitMb = (maxArtifactBytes / 1024 / 1024).toFixed(0)
  throw new Error(
    `The deployment artifact is ${actualMb} MB, which exceeds the ${limitMb} MB limit. ` +
      `Source: ${sourcePath}. Set source_dir in gantry.yml to the build output ` +
      `directory (e.g. "dist") so the zip excludes node_modules and other build inputs.`
  )
}

type ArtifactUploader = (inputs: ArtifactUploadInputs, artifact: Buffer) => Promise<void>

async function uploadArtifactToAws(inputs: ArtifactUploadInputs, artifact: Buffer): Promise<void> {
  if (!inputs.aws) {
    throw new Error('AWS credentials are required to upload the deployment artifact')
  }

  const s3Client = new S3Client({ region: inputs.region, credentials: inputs.aws })
  await s3Client.send(
    new PutObjectCommand({
      Bucket: inputs.bucketName,
      Key: inputs.objectKey,
      Body: artifact,
      ContentType: 'application/zip',
    })
  )
}

const ARTIFACT_UPLOADERS: Partial<Record<string, ArtifactUploader>> = {
  aws: uploadArtifactToAws,
}

async function executeArtifactUpload(
  inputs: ArtifactUploadInputs,
  context: TaskContext
): Promise<ArtifactUploadCliOutputsInput> {
  const upload = ARTIFACT_UPLOADERS[inputs.provider]
  if (!upload) {
    throw new Error('The artifact upload configuration is not valid.')
  }

  let artifact: Buffer
  if (inputs.source) {
    const { source } = inputs
    const client = new S3Client({
      region: source.region,
      credentials: requireSourceCredentials(source.aws),
    })
    artifact = await readObject(client, source.bucketName, source.objectKey)
  } else {
    const { sourceDir: absoluteSourcePath } = resolveSourceDir(
      requireStagingDir(context),
      inputs.packageSourcePath ?? '.'
    )
    artifact = await createZipArchive(absoluteSourcePath, inputs.excludePatterns)
    assertArtifactFits(artifact.length, inputs.maxArtifactBytes, absoluteSourcePath)
  }

  await upload(inputs, artifact)

  return {
    bucketName: inputs.bucketName,
    objectKey: inputs.objectKey,
    zipSize: artifact.length,
    success: true,
  }
}

/**
 * The artifact zip and the object upload both filter through this, so a pattern like
 * `wp-content/uploads/**` matches the same files in each. Globs match the full
 * relative path, never a basename.
 */
export function isPathExcluded(relativePath: string, excludePatterns?: string[] | null): boolean {
  if (!excludePatterns || excludePatterns.length === 0) {
    return false
  }
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\.?\//, '')
  return excludePatterns.some((pattern) => minimatch(normalized, pattern))
}

function createZipArchive(sourcePath: string, excludePatterns: string[] | null): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []

    const archive = new ZipArchive({ zlib: { level: 9 } })

    archive.on('data', (chunk: Buffer) => chunks.push(chunk))
    archive.on('end', () => {
      resolve(Buffer.concat(chunks))
    })
    archive.on('error', (err: Error) => {
      reject(err)
    })

    archive.directory(sourcePath, false, (entry) => {
      if (isPathExcluded(entry.name, excludePatterns)) {
        return false
      }
      return entry
    })
    void archive.finalize()
  })
}

function isWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate)
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  )
}

function resolveSourceDir(
  baseDir: string,
  sourcePath: string
): { rootReal: string; sourceDir: string } {
  const sourceDir = path.resolve(baseDir, sourcePath)

  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Source path not found: ${sourceDir}`)
  }

  const rootReal = fs.realpathSync(baseDir)
  if (!isWithin(fs.realpathSync(sourceDir), rootReal)) {
    throw new Error(`source_dir "${sourcePath}" resolves outside the project directory`)
  }

  return { rootReal, sourceDir }
}

function realPathWithinRoot(filePath: string, rootReal: string, displayPath: string): string {
  let realPath: string
  try {
    realPath = fs.realpathSync(filePath)
  } catch {
    throw new Error(`Cannot resolve "${displayPath}": it is missing or a broken symlink`)
  }
  if (!isWithin(realPath, rootReal)) {
    throw new Error(`"${displayPath}" is a symlink that points outside the project directory`)
  }
  return realPath
}

function validateUpload(
  upload: PresignedUpload,
  sourcePath: string,
  rootReal: string,
  hashByPath: Map<string, string>
): { upload: PresignedUpload; realPath: string; hash: string } {
  const segments = upload.path.split(/[\\/]/)
  if (
    !upload.path ||
    path.isAbsolute(upload.path) ||
    path.posix.isAbsolute(upload.path) ||
    segments.includes('..')
  ) {
    throw new Error(`Refusing to upload "${upload.path}": path must be relative to source_dir`)
  }

  const hash = hashByPath.get(upload.path)
  if (hash === undefined) {
    throw new Error(`Refusing to upload "${upload.path}": it is not in the submitted manifest`)
  }

  let protocol: string
  try {
    protocol = new URL(upload.url).protocol
  } catch {
    throw new Error(`Refusing to upload "${upload.path}": the upload URL is invalid`)
  }
  if (protocol !== 'https:') {
    throw new Error(`Refusing to upload "${upload.path}": the upload URL must use https`)
  }

  const realPath = realPathWithinRoot(path.join(sourcePath, upload.path), rootReal, upload.path)
  return { upload, realPath, hash }
}

// O_NOFOLLOW plus fstat narrows the window for swapping the path to a link or special file after validation.
function readRegularFile(realPath: string, displayPath: string): Buffer {
  const fd = fs.openSync(realPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    if (!fs.fstatSync(fd).isFile()) {
      throw new Error(`Refusing to upload "${displayPath}": it is not a regular file`)
    }
    return fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/** Follows a symlink only while its target stays inside `rootReal`; an escaping link throws. */
function getAllFiles(sourceDir: string, rootReal: string): string[] {
  const files: string[] = []

  const walk = (dirPath: string, ancestors: ReadonlySet<string>): void => {
    const realDir = fs.realpathSync(dirPath)
    if (ancestors.has(realDir)) {
      return
    }
    const lineage = new Set(ancestors).add(realDir)

    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const fullPath = path.join(dirPath, entry.name)
      const stat = entry.isSymbolicLink()
        ? fs.statSync(realPathWithinRoot(fullPath, rootReal, path.relative(sourceDir, fullPath)))
        : entry

      if (stat.isDirectory()) {
        walk(fullPath, lineage)
      } else if (stat.isFile()) {
        files.push(fullPath)
      }
    }
  }

  walk(sourceDir, new Set())
  return files
}

const STAGING_DIR_NAME = '.gantry'

function getStagingPath(projectDir: string): string {
  return path.join(projectDir, STAGING_DIR_NAME)
}

export function cleanStagingDir(projectDir: string): void {
  const stagingPath = getStagingPath(projectDir)
  fs.rmSync(stagingPath, { recursive: true, force: true })
  fs.mkdirSync(stagingPath, { recursive: true })
}

interface IgnoreScope {
  base: string
  ig: ReturnType<typeof ignore>
}

interface IgnoreScopes {
  gitignore: IgnoreScope[]
  gantryignore: IgnoreScope[]
}

type IgnoreVerdict = 'kept' | 'ignored' | 'env-blocked'

const ENV_FILE_RULES = ['.env', '.env.*', '!.env.example']

/**
 * Honours every `.gitignore` in the tree the way git does: rules are relative to
 * their own directory, and deeper files (including `!` negations) win. With
 * `useGitignore` false, `.gitignore` files are skipped, which WordPress needs
 * because projects often gitignore core files, including `index.php`.
 *
 * `.env` files are left out by default. `.gantryignore` files are read in both
 * modes and evaluated after every `.gitignore`, so a `!` there re-includes a
 * blocked `.env` file or a gitignored one.
 *
 * Returns the paths left out only by the default `.env` rule.
 */
export function copyToStagingDir(projectDir: string, useGitignore = true): string[] {
  const stagingPath = getStagingPath(projectDir)

  // `.gitignore` never lists `.git`, and a static service would publish it to a
  // public bucket. In submodules and worktrees `.git` is a file, not a directory.
  const alwaysIgnored = ignore().add(['.git', STAGING_DIR_NAME])
  const envBlocked: string[] = []

  copyDirRecursive(projectDir, stagingPath, {
    rootDir: projectDir,
    alwaysIgnored,
    useGitignore,
    envRules: { base: '', ig: ignore().add(ENV_FILE_RULES) },
    envBlocked,
  })

  return envBlocked
}

interface CopyContext {
  rootDir: string
  alwaysIgnored: ReturnType<typeof ignore>
  useGitignore: boolean
  envRules: IgnoreScope
  envBlocked: string[]
}

function loadIgnoreScope(dir: string, rootDir: string, fileName: string): IgnoreScope[] {
  const filePath = path.join(dir, fileName)
  if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
    return []
  }
  return [
    {
      base: path.relative(rootDir, dir).replace(/\\/g, '/'),
      ig: ignore().add(fs.readFileSync(filePath, 'utf-8')),
    },
  ]
}

function ignoreVerdict(
  relativePath: string,
  isDir: boolean,
  envRules: IgnoreScope,
  scopes: IgnoreScopes
): IgnoreVerdict {
  let ignored = false
  let decidedBy: IgnoreScope | null = null
  for (const scope of [envRules, ...scopes.gitignore, ...scopes.gantryignore]) {
    const scoped = scope.base ? relativePath.slice(scope.base.length + 1) : relativePath
    const result = scope.ig.test(isDir ? `${scoped}/` : scoped)
    if (result.ignored || result.unignored) {
      ignored = result.ignored
      decidedBy = scope
    }
  }
  if (!ignored) return 'kept'
  return decidedBy === envRules ? 'env-blocked' : 'ignored'
}

function copyDirRecursive(
  srcDir: string,
  destDir: string,
  context: CopyContext,
  parentScopes: IgnoreScopes = { gitignore: [], gantryignore: [] }
): void {
  const { rootDir, alwaysIgnored, useGitignore, envRules, envBlocked } = context
  const scopes: IgnoreScopes = {
    gitignore: useGitignore
      ? [...parentScopes.gitignore, ...loadIgnoreScope(srcDir, rootDir, '.gitignore')]
      : [],
    gantryignore: [
      ...parentScopes.gantryignore,
      ...loadIgnoreScope(srcDir, rootDir, '.gantryignore'),
    ],
  }

  const isIgnored = (relativePath: string, isDir: boolean): boolean => {
    if (alwaysIgnored.ignores(isDir ? `${relativePath}/` : relativePath)) return true
    const verdict = ignoreVerdict(relativePath, isDir, envRules, scopes)
    if (verdict === 'env-blocked') envBlocked.push(relativePath)
    return verdict !== 'kept'
  }

  const entries = fs.readdirSync(srcDir, { withFileTypes: true })

  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name)
    const destPath = path.join(destDir, entry.name)

    const relativePath = path.relative(rootDir, srcPath).replace(/\\/g, '/')

    // Recreate symlinks rather than copying their targets. `node_modules/.bin/*`
    // scripts resolve imports relative to the link's location, so a flattened copy
    // breaks only when the binary runs. A Dirent comes from lstat, so
    // `isDirectory()` is false even for a link to a directory.
    if (entry.isSymbolicLink()) {
      if (isIgnored(relativePath, false) || isIgnored(relativePath, true)) {
        continue
      }

      fs.symlinkSync(fs.readlinkSync(srcPath), destPath)
      continue
    }

    if (entry.isDirectory()) {
      if (isIgnored(relativePath, true)) {
        continue
      }

      fs.mkdirSync(destPath, { recursive: true })
      copyDirRecursive(srcPath, destPath, context, scopes)
    } else {
      if (isIgnored(relativePath, false)) {
        continue
      }

      fs.copyFileSync(srcPath, destPath)
    }
  }
}

export function removeStagingDir(projectDir: string): void {
  fs.rmSync(getStagingPath(projectDir), { recursive: true, force: true })
}

export function getStagingDirPath(projectDir: string): string {
  return getStagingPath(projectDir)
}
