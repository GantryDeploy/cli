import type { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const graphqlRequest = vi.hoisted(() => vi.fn())
const resolveAllEnvironments = vi.hoisted(() => vi.fn())
const resolveYaml = vi.hoisted(() => vi.fn())

vi.mock(import('./lib/client'), async (importOriginal) => ({
  ...(await importOriginal()),
  graphqlRequest,
}))
vi.mock(import('./lib/resolve-yaml'), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveAllEnvironments,
  resolveYaml,
}))
vi.mock(import('./lib/project-identity'), async (importOriginal) => ({
  ...(await importOriginal()),
  findConfigPath: () => '/home/dev/storefront/gantry.yml',
}))
vi.mock(import('./lib/stdin'), () => ({ readStdin: () => Promise.resolve('gpat_4kq9z2mw') }))
vi.mock(import('fs'), async (importOriginal) => ({
  ...(await importOriginal()),
  chmodSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
}))

const { buildProgram, commandExamples } = await import('./program')
const { exampleOutput } = await import('./lib/examples')

const storefront = { id: 'p9ue62', name: 'Storefront' }
const createdAt = '2026-11-03T12:00:00Z'

const responses: Record<string, unknown> = {
  VerifyLogin: {
    whoami: { teamIds: ['Tm4bcX'], kind: 'personal', tokenName: 'laptop', authenticated: true },
  },
  WhoAmI: {
    whoami: {
      teamId: 'Tm4bcX',
      teamIds: ['Tm4bcX'],
      kind: 'team',
      tokenName: 'ci-deploy',
      authenticated: true,
      isAdmin: false,
      access: [
        { resource: 'deployments', level: 'manage' },
        { resource: 'projects', level: 'view' },
        { resource: 'environments', level: 'view' },
      ],
    },
  },
  GetClouds: { clouds: [{ id: 'c4xp9w', name: 'Main account', provider: 'AWS', createdAt }] },
  GetProjects: {
    projects: [{ ...storefront, slug: 'storefront', tag: null, cloudProvider: 'aws', createdAt }],
  },
  GetEnvironments: {
    environments: [
      {
        id: 'e7tq4m',
        projectId: 'p9ue62',
        name: 'production',
        color: null,
        isProduction: true,
        createdAt,
      },
      {
        id: 'e2hw8n',
        projectId: 'p9ue62',
        name: 'staging',
        color: null,
        isProduction: false,
        createdAt,
      },
    ],
  },
  GetEnvironmentProjects: { projects: [storefront] },
  GetDeploymentsByVersion: {
    deploymentsByVersion: [
      {
        id: 'd5mr8t',
        status: 'COMPLETE',
        lastMessage: null,
        environmentName: 'production',
        deploymentType: 'deploy',
        startedAt: createdAt,
        completedAt: '2026-11-03T12:06:00Z',
      },
    ],
  },
}

const runs: [example: string, argv: string[]][] = [
  ['gantry login --token-stdin < gantry-token.txt', ['login', '--token-stdin']],
  ['gantry whoami', ['whoami']],
  ['gantry clouds list', ['clouds', 'list']],
  ['gantry projects list', ['projects', 'list']],
  ['gantry envs list', ['envs', 'list']],
  ['gantry envs list --project p9ue62', ['envs', 'list', '--project', 'p9ue62']],
  ['gantry validate', ['validate']],
  [
    'gantry validate --env production --var image_tag=1.4.2',
    ['validate', '--env', 'production', '--var', 'image_tag=1.4.2'],
  ],
  ['gantry deployments list --version v3hz7k', ['deployments', 'list', '--version', 'v3hz7k']],
]

function everyCommand(command: Command): Command[] {
  return command.commands.flatMap((child) => [child, ...everyCommand(child)])
}

function examplesWithOutput(): Map<string, string> {
  const outputs = new Map<string, string>()
  for (const command of everyCommand(buildProgram())) {
    for (const example of commandExamples(command)) {
      if (example.output !== undefined) outputs.set(example.command, example.output)
    }
  }
  return outputs
}

describe('example output', () => {
  let printed: string[]

  beforeEach(() => {
    printed = []
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      printed.push(String(line))
    })
    graphqlRequest.mockImplementation((query: string) => {
      const name = Object.keys(responses).find((candidate) =>
        new RegExp(`query ${candidate}\\b`).test(query)
      )
      if (!name) return Promise.reject(new Error(`No response for ${query}`))
      return Promise.resolve(responses[name])
    })
    resolveAllEnvironments.mockResolvedValue({ ok: true, environments: ['production'] })
    resolveYaml.mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each(runs)('%s shows what the command prints', async (example, argv) => {
    await buildProgram().parseAsync(['node', 'gantry', ...argv])

    expect(examplesWithOutput().get(example)).toBe(exampleOutput(printed.join('\n')))
  })

  it('shows output only on the read-only examples run here', () => {
    expect([...examplesWithOutput().keys()].sort()).toEqual(runs.map(([example]) => example).sort())
  })

  it('shows output without escape codes or trailing blank lines', () => {
    for (const output of examplesWithOutput().values()) {
      expect(output).toBe(exampleOutput(output))
      expect(output).not.toBe('')
    }
  })
})
