import { describe, expect, it } from 'vitest'

import { readLiftConfig } from './lift-config'

describe('readLiftConfig', () => {
  it('reads environments and a full setup block', () => {
    const config = readLiftConfig({
      type: 'project',
      environments: { production: {} },
      setup: {
        commands: ['npm ci', 'npm run build'],
        working_dir: 'app',
        use_gitignore: false,
        builds: {
          api: {
            dockerfile: 'Dockerfile',
            working_dir: 'svc',
            args: { NODE_ENV: 'production' },
            docker_target: 'prod',
            depends_on: 'base',
          },
        },
      },
    })

    expect(config).toEqual({
      environments: { production: {} },
      setup: {
        commands: ['npm ci', 'npm run build'],
        working_dir: 'app',
        use_gitignore: false,
        builds: {
          api: {
            dockerfile: 'Dockerfile',
            working_dir: 'svc',
            args: { NODE_ENV: 'production' },
            docker_target: 'prod',
            depends_on: 'base',
          },
        },
      },
    })
  })

  it('keeps a named build secrets map as given', () => {
    const secrets = {
      github_token: { env: 'GITHUB_TOKEN' },
      'npm.registry-token': { ref: 'mindsize-ci:NPM_TOKEN' },
      sentry_dsn: { insecure: 'https://k3y@o12.ingest.sentry.io/41' },
    }

    const config = readLiftConfig({
      environments: { production: {} },
      setup: { builds: { web: { dockerfile: 'Dockerfile', secrets } } },
    })

    expect(config.setup?.builds?.web.secrets).toEqual(secrets)
  })

  it('names an invalid secrets map', () => {
    expect(() =>
      readLiftConfig({
        environments: {},
        setup: { builds: { web: { dockerfile: 'Dockerfile', secrets: ['github_token'] } } },
      })
    ).toThrow('The resolved project config has an invalid "setup.builds.web.secrets".')
  })

  it.each([
    'GITHUB_TOKEN',
    'gh-registry:token',
    { env: 42 },
    { env: 'GITHUB_TOKEN', file: '.npmrc' },
    {},
  ])('refuses the secret source %j', (source) => {
    expect(() =>
      readLiftConfig({
        environments: {},
        setup: { builds: { web: { dockerfile: 'Dockerfile', secrets: { github_token: source } } } },
      })
    ).toThrow('The resolved project config has an invalid "setup.builds.web.secrets.github_token".')
  })

  it('accepts a config with no setup block', () => {
    expect(readLiftConfig({ environments: { staging: {} } })).toEqual({
      environments: { staging: {} },
      setup: undefined,
    })
  })

  it.each([
    ['environments', { environments: [] }],
    ['setup', { environments: {}, setup: 'npm run build' }],
    ['setup.commands', { environments: {}, setup: { commands: [1] } }],
    ['setup.working_dir', { environments: {}, setup: { working_dir: 3 } }],
    ['setup.use_gitignore', { environments: {}, setup: { use_gitignore: 'yes' } }],
    ['setup.builds', { environments: {}, setup: { builds: [] } }],
    ['setup.builds.api', { environments: {}, setup: { builds: { api: { args: {} } } } }],
    [
      'setup.builds.api.args.PORT',
      { environments: {}, setup: { builds: { api: { dockerfile: 'D', args: { PORT: 80 } } } } },
    ],
  ])('names the invalid field "%s"', (path, config) => {
    expect(() => readLiftConfig(config)).toThrow(
      `The resolved project config has an invalid "${path}".`
    )
  })
})
