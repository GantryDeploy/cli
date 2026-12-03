import { readFileSync } from 'fs'

import { Command } from 'commander'

import { registerBastionsCommand } from './commands/bastions'
import { registerCachesCommand } from './commands/caches'
import { registerCertificatesCommand } from './commands/certificates'
import { registerCleanupCommand } from './commands/cleanup'
import { registerCloudsCommand } from './commands/clouds'
import { registerClustersCommand } from './commands/clusters'
import { registerDatabasesCommand } from './commands/databases'
import { registerDeployCommand, registerRollbackCommand } from './commands/deploy'
import { registerDeploymentsCommand } from './commands/deployments'
import { registerDnsCommand } from './commands/dns'
import { registerDomainsCommand } from './commands/domains'
import { registerEnvCommand } from './commands/env'
import { registerEnvironmentsCommand } from './commands/environments'
import { registerFilesystemsCommand } from './commands/filesystems'
import { registerFirewallsCommand } from './commands/firewalls'
import { registerLiftCommand } from './commands/lift'
import { registerLoadBalancersCommand } from './commands/load-balancers'
import { registerLoginCommand } from './commands/login'
import { registerLogsCommand } from './commands/logs'
import { registerNetworksCommand } from './commands/networks'
import { registerOriginLockCommand } from './commands/origin-lock'
import { registerPreviewCommand } from './commands/preview'
import { registerProjectsCommand } from './commands/projects'
import { registerRegionsCommand } from './commands/regions'
import { registerResolveCommand } from './commands/resolve'
import { registerRunCommand } from './commands/run'
import { registerSecretsCommand } from './commands/secrets'
import { registerShellCommand } from './commands/shell'
import { registerTeardownCommand } from './commands/teardown'
import { registerValidateCommand } from './commands/validate'
import { registerVersionsCommand } from './commands/versions'
import { registerWhoamiCommand } from './commands/whoami'
import { setApiSection } from './lib/api-sections'
import { setCliVersion, setCommand } from './lib/client-identity'
import { setTeam } from './lib/config'
import { isRecord } from './lib/is-record'

// src/program.ts and the bundled dist/*.js all sit one level below package.json.
function packageVersion(): string {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf-8')
  )
  if (!isRecord(manifest) || typeof manifest.version !== 'string') {
    throw new Error('package.json has no version.')
  }
  return manifest.version
}

interface CommandGroup {
  title: string
  commands: [register: (program: Command) => void, apiSection: string | null][]
}

export function buildProgram(): Command {
  const program = new Command()
  const version = packageVersion()
  setCliVersion(version)

  program
    .name('gantry')
    .description('Gantry CLI - Command line interface for Gantry')
    .version(version)
    .option('-C, --cwd <directory>', 'Change working directory')
    .option(
      '-T, --team <teamId>',
      'Team to act on, using a team ID from `gantry whoami`, for a personal token that covers more than one (also GANTRY_TEAM)'
    )
    // `run` needs passThroughOptions() to forward a target command's own flags. Global
    // options always come before the subcommand, so other commands are unaffected.
    .enablePositionalOptions()

  // Each group lists its commands in `--help` and docs sidebar order, each with the public API
  // reference section it uses. The API reference uses the same group names.
  const groups: CommandGroup[] = [
    {
      title: 'Account',
      commands: [
        [registerLoginCommand, null],
        [registerWhoamiCommand, 'user'],
      ],
    },
    {
      title: 'Projects',
      commands: [
        [registerProjectsCommand, 'projects'],
        [registerEnvironmentsCommand, 'environments'],
      ],
    },
    {
      title: 'Config',
      commands: [
        [registerValidateCommand, 'project-config'],
        [registerResolveCommand, 'project-config'],
        [registerEnvCommand, 'env-vars'],
      ],
    },
    {
      title: 'Deploy',
      commands: [
        [registerLiftCommand, 'releases'],
        [registerRollbackCommand, 'releases'],
        [registerDeployCommand, 'releases'],
        [registerPreviewCommand, 'preview-environments'],
        [registerVersionsCommand, 'versions'],
        [registerDeploymentsCommand, 'deployments'],
        [registerCleanupCommand, 'cleanup'],
        [registerTeardownCommand, 'teardown'],
      ],
    },
    {
      title: 'Exec',
      commands: [
        [registerRunCommand, 'command-runs'],
        [registerShellCommand, 'command-runs'],
      ],
    },
    { title: 'Logs', commands: [[registerLogsCommand, 'logs']] },
    {
      title: 'Compute',
      commands: [
        [registerClustersCommand, 'clusters'],
        [registerBastionsCommand, 'bastions'],
      ],
    },
    {
      title: 'Data',
      commands: [
        [registerDatabasesCommand, 'databases'],
        [registerCachesCommand, 'caches'],
      ],
    },
    { title: 'Storage', commands: [[registerFilesystemsCommand, 'filesystems']] },
    {
      title: 'Networking',
      commands: [
        [registerNetworksCommand, 'networks'],
        [registerLoadBalancersCommand, 'load-balancers'],
      ],
    },
    {
      title: 'Edge',
      commands: [
        [registerDomainsCommand, 'domains'],
        [registerDnsCommand, 'domains'],
        [registerCertificatesCommand, 'certificates'],
        [registerFirewallsCommand, 'firewalls'],
        [registerOriginLockCommand, 'domains'],
      ],
    },
    {
      title: 'Admin',
      commands: [
        [registerCloudsCommand, 'clouds'],
        [registerRegionsCommand, 'clouds'],
        [registerSecretsCommand, 'secrets'],
      ],
    },
  ]
  for (const { title, commands } of groups) {
    program.commandsGroup(`${title}:`)
    for (const [register, section] of commands) {
      register(program)
      const command = program.commands.at(-1)
      if (command === undefined) throw new Error(`${register.name} registered no command`)
      setApiSection(command, section)
    }
  }

  // One place to record the global `--team`, rather than every command reading it
  // off `optsWithGlobals()` and threading it down to its request.
  program.hook('preAction', (thisCommand, actionCommand) => {
    setTeam(thisCommand.opts<{ team?: string }>().team)
    setCommand(actionCommand)
  })

  return program
}

export { commandApiSection } from './lib/api-sections'
export { commandExamples } from './lib/examples'
export type { CommandExample } from './lib/examples'
