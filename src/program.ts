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

  // Each group applies to the commands registered after it, in `--help` and the docs sidebar.
  // The public API reference uses the same group names.
  program.commandsGroup('Account:')
  registerLoginCommand(program)
  registerWhoamiCommand(program)
  registerCloudsCommand(program)
  registerRegionsCommand(program)

  program.commandsGroup('Projects:')
  registerProjectsCommand(program)
  registerEnvironmentsCommand(program)

  program.commandsGroup('Config:')
  registerValidateCommand(program)
  registerResolveCommand(program)
  registerEnvCommand(program)
  registerSecretsCommand(program)

  program.commandsGroup('Deploy and release:')
  registerLiftCommand(program)
  registerRollbackCommand(program)
  registerDeployCommand(program)
  registerPreviewCommand(program)
  registerVersionsCommand(program)
  registerDeploymentsCommand(program)
  registerCleanupCommand(program)
  registerTeardownCommand(program)

  program.commandsGroup('Run and inspect:')
  registerRunCommand(program)
  registerShellCommand(program)
  registerLogsCommand(program)

  program.commandsGroup('Resources:')
  registerClustersCommand(program)
  registerDatabasesCommand(program)
  registerCachesCommand(program)
  registerFilesystemsCommand(program)

  program.commandsGroup('Networking:')
  registerNetworksCommand(program)
  registerBastionsCommand(program)
  registerLoadBalancersCommand(program)
  registerFirewallsCommand(program)
  registerDomainsCommand(program)
  registerCertificatesCommand(program)
  registerDnsCommand(program)
  registerOriginLockCommand(program)

  // One place to record the global `--team`, rather than every command reading it
  // off `optsWithGlobals()` and threading it down to its request.
  program.hook('preAction', (thisCommand, actionCommand) => {
    setTeam(thisCommand.opts<{ team?: string }>().team)
    setCommand(actionCommand)
  })

  return program
}

export { commandExamples } from './lib/examples'
export type { CommandExample } from './lib/examples'
