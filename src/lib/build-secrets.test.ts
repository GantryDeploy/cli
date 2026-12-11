import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  graphqlRequest: vi.fn(),
  readAwsSecretDocuments: vi.fn(),
}))

vi.mock(import('./client'), async (importOriginal) => ({
  ...(await importOriginal()),
  graphqlRequest: mocks.graphqlRequest,
}))
vi.mock('./clouds/aws-build-secrets', () => ({
  readAwsSecretDocuments: mocks.readAwsSecretDocuments,
}))

const {
  buildSecretValue,
  declaredBuildSecrets,
  dockerBuildSecrets,
  readBuildSecretSource,
  readSecretStore,
  readsSecretStore,
  sourceOfBuildSecret,
  unsetBuildSecretWarnings,
} = await import('./build-secrets')

const CMS_KEY = 'cms_live_7Hq2Zp4Vx9Lm3Rt8'
const store = new Map([['cms', { API_KEY: CMS_KEY }]])

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('readBuildSecretSource', () => {
  it.each([
    [{ env: 'NPM_TOKEN' }, { env: 'NPM_TOKEN' }],
    [{ ref: 'cms:API_KEY' }, { ref: 'cms:API_KEY' }],
    [{ insecure: 'public-read-token' }, { insecure: 'public-read-token' }],
  ])('reads %j', (value, source) => {
    expect(readBuildSecretSource(value)).toEqual(source)
  })

  it.each([['NPM_TOKEN'], [{ env: 'NPM_TOKEN', ref: 'cms:API_KEY' }], [{ file: '.token' }], [{}]])(
    'rejects %j',
    (value) => {
      expect(readBuildSecretSource(value)).toBeUndefined()
    }
  )
})

describe('sourceOfBuildSecret', () => {
  it('keeps an empty plain-text value as plain text', () => {
    expect(sourceOfBuildSecret({ env: null, ref: null, insecure: '' })).toEqual({ insecure: '' })
  })

  it('refuses a secret with no source', () => {
    expect(() => sourceOfBuildSecret({ env: null, ref: null, insecure: null })).toThrow(
      'The build secret configuration is not valid.'
    )
  })
})

describe('declaredBuildSecrets', () => {
  const config = {
    setup: {
      builds: { web: { dockerfile: 'Dockerfile', secrets: { github_token: { ref: 'ci:TOKEN' } } } },
    },
    services: {
      site: {
        build: {
          commands: 'npm run build',
          secrets: { CMS_API_KEY: { ref: 'cms-staging:API_KEY' }, NPM_TOKEN: { env: 'NPM_TOKEN' } },
        },
      },
      api: { build: 'web' },
    },
    environments: {
      production: {
        services: { site: { build: { secrets: { CMS_API_KEY: { ref: 'cms:API_KEY' } } } } },
      },
    },
  }

  it("lists named-build secrets, then each service's with the environment merged over them", () => {
    expect(declaredBuildSecrets(config, 'production')).toEqual([
      { owner: 'Build "web"', name: 'github_token', source: { ref: 'ci:TOKEN' } },
      { owner: 'Service "site"', name: 'CMS_API_KEY', source: { ref: 'cms:API_KEY' } },
      { owner: 'Service "site"', name: 'NPM_TOKEN', source: { env: 'NPM_TOKEN' } },
    ])
  })

  it('reads the store only when a secret has a ref', () => {
    expect(readsSecretStore(declaredBuildSecrets(config, 'production'))).toBe(true)
    expect(readsSecretStore([{ owner: 'Service "site"', name: 'X', source: { env: 'X' } }])).toBe(
      false
    )
  })

  it('warns only for an unset env source', () => {
    vi.stubEnv('NPM_TOKEN', '')

    expect(unsetBuildSecretWarnings(declaredBuildSecrets(config, 'production'))).toEqual([
      'Service "site": NPM_TOKEN is not set, so build secret "NPM_TOKEN" is empty.',
    ])
  })
})

describe('buildSecretValue', () => {
  it('reads each kind of source', () => {
    vi.stubEnv('CI_NPM_TOKEN', 'npm_Q8wE3rT6yU1iO4pA')

    expect(buildSecretValue('NPM_TOKEN', { env: 'CI_NPM_TOKEN' }, store)).toBe(
      'npm_Q8wE3rT6yU1iO4pA'
    )
    expect(buildSecretValue('CMS_API_KEY', { ref: 'cms:API_KEY' }, store)).toBe(CMS_KEY)
    expect(buildSecretValue('DSN', { insecure: 'public-read-token' }, store)).toBe(
      'public-read-token'
    )
  })

  it('is undefined for an empty variable', () => {
    vi.stubEnv('CI_NPM_TOKEN', '')

    expect(buildSecretValue('NPM_TOKEN', { env: 'CI_NPM_TOKEN' }, store)).toBeUndefined()
  })

  it('refuses a ref whose secret was not read', () => {
    expect(() => buildSecretValue('CMS_API_KEY', { ref: 'cms-dev:API_KEY' }, store)).toThrow(
      'Build secret CMS_API_KEY: secret cms-dev was not read.'
    )
  })
})

describe('dockerBuildSecrets', () => {
  it("keeps an env source's own variable and gives other values a docker-only variable", () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_R8x2kQ7vN4mZ1pL9wT3c')

    expect(
      dockerBuildSecrets(
        {
          github_token: { env: 'GITHUB_TOKEN' },
          cms_key: { ref: 'cms:API_KEY' },
          dsn: { insecure: 'public-read-token' },
        },
        store
      )
    ).toEqual({
      secrets: {
        github_token: { env: 'GITHUB_TOKEN' },
        cms_key: { env: 'GANTRY_BUILD_SECRET_1' },
        dsn: { env: 'GANTRY_BUILD_SECRET_2' },
      },
      env: { GANTRY_BUILD_SECRET_1: CMS_KEY, GANTRY_BUILD_SECRET_2: 'public-read-token' },
      values: ['ghp_R8x2kQ7vN4mZ1pL9wT3c', CMS_KEY, 'public-read-token'],
    })
  })
})

describe('readSecretStore', () => {
  it("reads the granted secrets with the cloud's reader", async () => {
    const aws = {
      credentials: {
        accessKeyId: 'ASIAEXAMPLEKEY',
        secretAccessKey: 'session-secret',
        sessionToken: 'session-token',
      },
      secrets: [
        {
          name: 'cms',
          region: 'us-east-1',
          secretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:cms-Ab12',
        },
      ],
    }
    mocks.graphqlRequest.mockResolvedValue({ buildSecretAccess: { provider: 'aws', aws } })
    mocks.readAwsSecretDocuments.mockResolvedValue(store)

    expect(await readSecretStore('ver_1')).toBe(store)
    expect(mocks.graphqlRequest.mock.calls[0][1]).toEqual({ versionId: 'ver_1' })
    expect(mocks.readAwsSecretDocuments).toHaveBeenCalledWith(aws)
  })

  it('is empty when the API grants nothing to read', async () => {
    mocks.graphqlRequest.mockResolvedValue({ buildSecretAccess: { provider: 'aws', aws: null } })

    expect(await readSecretStore('ver_1')).toEqual(new Map())
  })
})
