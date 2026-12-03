import type { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildProgram, commandApiSection, commandExamples } from './program'

function subcommand(parent: Command, ...path: string[]): Command {
  return path.reduce((command, name) => {
    const found = command.commands.find((child) => child.name() === name)
    if (!found) throw new Error(`No command ${name} under ${command.name()}`)
    return found
  }, parent)
}

describe('buildProgram', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('builds the command tree without calling the API', () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const program = buildProgram()

    expect(program.name()).toBe('gantry')
    expect(program.commands.map((command) => command.name())).toEqual(
      expect.arrayContaining(['lift', 'deploy', 'run', 'shell', 'env'])
    )
    expect(fetchSpy.mock.calls).toEqual([])
  })

  it('describes the environment argument of deploy cutover', () => {
    const args = subcommand(buildProgram(), 'deploy', 'cutover').registeredArguments

    expect(args.map((arg) => [arg.name(), arg.description])).toEqual([
      ['environment', 'Environment name'],
    ])
  })

  it.each([['run'], ['shell'], ['logs']])('refuses %s without an environment', async (name) => {
    const program = buildProgram()
    let error = ''
    subcommand(program, name)
      .exitOverride()
      .configureOutput({ writeErr: (text) => (error += text) })

    await expect(program.parseAsync(['node', 'gantry', name, 'web'])).rejects.toMatchObject({
      code: 'commander.missingMandatoryOptionValue',
    })
    expect(error).toContain("required option '-e, --env <environment>' not specified")
  })

  it.each([
    ['run'],
    ['shell'],
    ['logs'],
    ['versions', 'list'],
    ['deployments', 'list'],
    ['validate'],
    ['env', 'get'],
  ])('takes the environment as -e, --env on %s', (...path) => {
    const option = subcommand(buildProgram(), ...path).options.find((o) => o.long === '--env')

    expect(option?.flags).toBe('-e, --env <environment>')
  })

  it('records the examples declared on run', () => {
    expect(
      commandExamples(subcommand(buildProgram(), 'run')).map((example) => example.command)
    ).toEqual([
      'gantry run --env production web -- php artisan migrate --force',
      'gantry run --env production web -- migrate --force',
    ])
  })

  it('gives every command --help lists at least one example that starts with gantry', () => {
    const visible = (command: Command): Command[] => {
      const listed = new Set(command.createHelp().visibleCommands(command))
      return command.commands
        .filter((child) => listed.has(child))
        .flatMap((child) => [child, ...visible(child)])
    }
    const pathOf = (command: Command): string =>
      command.parent ? `${pathOf(command.parent)} ${command.name()}` : command.name()

    const missing = visible(buildProgram()).flatMap((command) => {
      const examples = commandExamples(command)
      if (examples.length === 0) return [`${pathOf(command)}: no examples`]
      return examples
        .filter((example) => !example.command.startsWith('gantry '))
        .map((example) => `${pathOf(command)}: ${example.command}`)
    })

    expect(missing).toEqual([])
  })

  it('puts every top-level command in a task group, in help order', () => {
    const groups = new Map<string, string[]>()
    for (const command of buildProgram().commands) {
      const group = command.helpGroup()
      groups.set(group, [...(groups.get(group) ?? []), command.name()])
    }

    expect([...groups]).toEqual([
      ['Account:', ['login', 'whoami']],
      ['Projects:', ['projects', 'envs']],
      ['Config:', ['validate', 'resolve', 'env']],
      [
        'Deploy:',
        ['lift', 'rollback', 'deploy', 'preview', 'versions', 'deployments', 'cleanup', 'teardown'],
      ],
      ['Exec:', ['run', 'shell']],
      ['Logs:', ['logs']],
      ['Compute:', ['clusters', 'bastions']],
      ['Data:', ['databases', 'caches']],
      ['Storage:', ['filesystems']],
      ['Networking:', ['networks', 'load-balancers']],
      ['Edge:', ['domains', 'dns', 'certificates', 'firewalls', 'origin-lock']],
      ['Admin:', ['clouds', 'regions', 'secrets']],
    ])
  })

  it('names the API reference section each top-level command uses', () => {
    const sections = Object.fromEntries(
      buildProgram().commands.map((command) => [command.name(), commandApiSection(command)])
    )

    expect(sections).toEqual({
      login: null,
      whoami: 'user',
      projects: 'projects',
      envs: 'environments',
      validate: 'project-config',
      resolve: 'project-config',
      env: 'env-vars',
      lift: 'releases',
      rollback: 'releases',
      deploy: 'releases',
      preview: 'preview-environments',
      versions: 'versions',
      deployments: 'deployments',
      cleanup: 'cleanup',
      teardown: 'teardown',
      run: 'command-runs',
      shell: 'command-runs',
      logs: 'logs',
      clusters: 'clusters',
      bastions: 'bastions',
      databases: 'databases',
      caches: 'caches',
      filesystems: 'filesystems',
      networks: 'networks',
      'load-balancers': 'load-balancers',
      domains: 'domains',
      dns: 'domains',
      certificates: 'certificates',
      firewalls: 'firewalls',
      'origin-lock': 'domains',
      clouds: 'clouds',
      regions: 'clouds',
      secrets: 'secrets',
    })
  })

  it('names no API section below the top level', () => {
    expect(commandApiSection(subcommand(buildProgram(), 'databases', 'list'))).toBeNull()
  })

  it('lists commands under their task group headings in gantry --help', () => {
    const help = buildProgram().helpInformation()

    expect(help.match(/^\S.*:$/gm)).toEqual([
      'Options:',
      'Account:',
      'Projects:',
      'Config:',
      'Deploy:',
      'Exec:',
      'Logs:',
      'Compute:',
      'Data:',
      'Storage:',
      'Networking:',
      'Edge:',
      'Admin:',
      'Commands:',
    ])
    expect(help).toMatch(/^Commands:\n {2}help \[command\]/m)
  })
})
