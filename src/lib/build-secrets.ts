import type {
  BuildSecretAccessMutation,
  BuildSecretAccessMutationVariables,
} from '../generated/graphql'

import { graphqlRequest } from './client'
import { readAwsSecretDocuments } from './clouds/aws-build-secrets'
import { isRecord } from './is-record'

/** Where a build secret's value comes from. Exactly one per secret. */
export type BuildSecretSource = { env: string } | { ref: string } | { insecure: string }

/** Each secret-store secret a lift reads, by slug, as its key-value document. */
export type SecretStoreValues = Map<string, Record<string, string>>

/** A build secret as `gantry.yml` declares it, with the build that uses it. */
export interface DeclaredBuildSecret {
  /** `Build "web"` for a named build, `Service "site"` for a command build. */
  owner: string
  name: string
  source: BuildSecretSource
}

const BUILD_SECRET_ACCESS_MUTATION = /* GraphQL */ `
  mutation BuildSecretAccess($versionId: String!) {
    buildSecretAccess(versionId: $versionId) {
      provider
      aws {
        credentials {
          accessKeyId
          secretAccessKey
          sessionToken
        }
        secrets {
          name
          region
          secretArn
        }
      }
    }
  }
`

/** The source a `{ env }`, `{ ref }` or `{ insecure }` entry names, or undefined for any other shape. */
export function readBuildSecretSource(value: unknown): BuildSecretSource | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 1) return undefined
  if (typeof value.env === 'string') return { env: value.env }
  if (typeof value.ref === 'string') return { ref: value.ref }
  if (typeof value.insecure === 'string') return { insecure: value.insecure }
  return undefined
}

/** The source of a build secret the API sent with a build step. */
export function sourceOfBuildSecret(secret: {
  env?: string | null
  ref?: string | null
  insecure?: string | null
}): BuildSecretSource {
  if (secret.env) return { env: secret.env }
  if (secret.ref) return { ref: secret.ref }
  if (typeof secret.insecure === 'string') return { insecure: secret.insecure }
  throw new Error('The build secret configuration is not valid.')
}

function secretsOf(build: unknown): [string, BuildSecretSource][] {
  if (!isRecord(build) || !isRecord(build.secrets)) return []
  return Object.entries(build.secrets).flatMap(([name, value]) => {
    const source = readBuildSecretSource(value)
    return source ? [[name, source]] : []
  })
}

/**
 * Every build secret a lift of `environment` uses, from the server-resolved config: named builds'
 * secrets, then each service's build secrets with the environment's merged over them.
 */
export function declaredBuildSecrets(
  config: Record<string, unknown>,
  environment: string
): DeclaredBuildSecret[] {
  const declared: DeclaredBuildSecret[] = []

  const setup = config.setup
  if (isRecord(setup) && isRecord(setup.builds)) {
    for (const [buildName, build] of Object.entries(setup.builds)) {
      for (const [name, source] of secretsOf(build)) {
        declared.push({ owner: `Build "${buildName}"`, name, source })
      }
    }
  }

  const environments = isRecord(config.environments) ? config.environments : {}
  const envConfig = environments[environment]
  const envServices = isRecord(envConfig) && isRecord(envConfig.services) ? envConfig.services : {}
  if (isRecord(config.services)) {
    for (const [serviceName, service] of Object.entries(config.services)) {
      const envService = envServices[serviceName]
      const merged = new Map([
        ...secretsOf(isRecord(service) ? service.build : undefined),
        ...secretsOf(isRecord(envService) ? envService.build : undefined),
      ])
      for (const [name, source] of merged) {
        declared.push({ owner: `Service "${serviceName}"`, name, source })
      }
    }
  }

  return declared
}

export function unsetBuildSecretWarnings(declared: DeclaredBuildSecret[]): string[] {
  return declared.flatMap(({ owner, name, source }) =>
    'env' in source && !process.env[source.env]
      ? [`${owner}: ${source.env} is not set, so build secret "${name}" is empty.`]
      : []
  )
}

export function readsSecretStore(declared: DeclaredBuildSecret[]): boolean {
  return declared.some(({ source }) => 'ref' in source)
}

/**
 * The value a build secret resolves to on this machine. Undefined for an unset `env` variable,
 * which the build decides how to handle. A `ref` must have been read with `readSecretStore`.
 */
export function buildSecretValue(
  name: string,
  source: BuildSecretSource,
  store: SecretStoreValues
): string | undefined {
  if ('env' in source) {
    const value = process.env[source.env]
    return value === '' ? undefined : value
  }
  if ('insecure' in source) return source.insecure
  const colon = source.ref.indexOf(':')
  const slug = source.ref.slice(0, colon)
  const key = source.ref.slice(colon + 1)
  const document = store.get(slug)
  if (!document) throw new Error(`Build secret ${name}: secret ${slug} was not read.`)
  if (!(key in document)) throw new Error(`Build secret ${name}: ${slug} has no key ${key}.`)
  return document[key]
}

/** Throws for the first `ref` whose secret or key the read store doesn't hold. */
export function checkSecretStoreRefs(
  declared: DeclaredBuildSecret[],
  store: SecretStoreValues
): void {
  for (const { name, source } of declared) {
    if ('ref' in source) buildSecretValue(name, source, store)
  }
}

export function emptySecretStore(): SecretStoreValues {
  return new Map<string, Record<string, string>>()
}

export interface DockerBuildSecrets {
  /** BuildKit secret id to the docker process's variable that holds its value. */
  secrets: Record<string, { env: string }>
  /** Variables to set for the docker process only: the `ref` and `insecure` values. */
  env: Record<string, string>
  /** Every value the build can see, to mask in its output. */
  values: string[]
}

/**
 * How a named build's secrets reach `docker build --secret`. An `env` source keeps the build
 * machine's own variable; a `ref` or `insecure` value goes into a variable set for docker only.
 */
export function dockerBuildSecrets(
  secrets: Record<string, BuildSecretSource>,
  store: SecretStoreValues
): DockerBuildSecrets {
  const result: DockerBuildSecrets = { secrets: {}, env: {}, values: [] }
  Object.entries(secrets).forEach(([id, source], index) => {
    const value = buildSecretValue(id, source, store)
    if (value !== undefined) result.values.push(value)
    if ('env' in source) {
      result.secrets[id] = { env: source.env }
      return
    }
    const variable = `GANTRY_BUILD_SECRET_${String(index)}`
    result.secrets[id] = { env: variable }
    if (value !== undefined) result.env[variable] = value
  })
  return result
}

/**
 * Read every secret-store secret the version's lift uses, with the short-lived access the API
 * grants. The values stay in this process: they are never sent to the API or written to disk.
 */
export async function readSecretStore(versionId: string): Promise<SecretStoreValues> {
  const { buildSecretAccess } = await graphqlRequest<
    BuildSecretAccessMutation,
    BuildSecretAccessMutationVariables
  >(BUILD_SECRET_ACCESS_MUTATION, { versionId })

  if (buildSecretAccess.aws) return readAwsSecretDocuments(buildSecretAccess.aws)
  return new Map()
}
