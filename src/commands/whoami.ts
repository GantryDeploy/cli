import type { Command } from 'commander'

import type { WhoAmIQuery, WhoAmIQueryVariables } from '../generated/graphql'
import { formatApiError, graphqlRequest } from '../lib/client'
import { addExamples, exampleOutput } from '../lib/examples'
import { printError } from '../lib/output'
import { sanitizeTerminal } from '../lib/sanitize'

const WHOAMI_QUERY = /* GraphQL */ `
  query WhoAmI {
    whoami {
      teamId
      teamIds
      kind
      tokenName
      authenticated
      isAdmin
      access {
        resource
        level
      }
    }
  }
`

export function registerWhoamiCommand(program: Command): void {
  const whoamiCmd = program
    .command('whoami')
    .description('Display information about the authenticated user/token')
    .action(async () => {
      try {
        const data = await graphqlRequest<WhoAmIQuery, WhoAmIQueryVariables>(WHOAMI_QUERY)
        console.log(identity(data.whoami))
      } catch (error) {
        printError(formatApiError(error))
        process.exit(1)
      }
    })

  addExamples(whoamiCmd, [
    {
      command: 'gantry whoami',
      description: 'Show the token in use, and the teams it covers',
      output: exampleOutput(
        identity({
          teamId: 'Tm4bcX',
          teamIds: ['Tm4bcX'],
          kind: 'team',
          tokenName: 'ci-deploy',
          authenticated: true,
          isAdmin: false,
          access: [
            { resource: 'projects', level: 'view' },
            { resource: 'environments', level: 'view' },
            { resource: 'deployments', level: 'manage' },
          ],
        })
      ),
    },
  ])
}

function identity(whoami: WhoAmIQuery['whoami']): string {
  // Having no team selected is a normal answer; `whoami` itself needs none.
  const teams = whoami.teamIds.length > 0 ? whoami.teamIds.join(', ') : 'none'
  const access = [...whoami.access].sort((a, b) => a.resource.localeCompare(b.resource))
  return [
    '  \x1b[1mAuthenticated\x1b[0m',
    '',
    `  Token:           \x1b[36m${sanitizeTerminal(whoami.tokenName)}\x1b[0m (${whoami.kind === 'team' ? 'team token' : 'personal token'})`,
    `  Role:            \x1b[36m${whoami.isAdmin ? 'Admin' : 'Member'}\x1b[0m`,
    `  Teams:           \x1b[36m${teams}\x1b[0m`,
    `  Acting on:       \x1b[36m${whoami.teamId ?? 'not set (pass --team)'}\x1b[0m`,
    '',
    `  \x1b[1mAccess\x1b[0m (${String(whoami.access.length)})`,
    ...access.map(
      (entry) =>
        `    \x1b[36m${sanitizeTerminal(entry.resource)}\x1b[0m: ${sanitizeTerminal(entry.level)}`
    ),
    '',
  ].join('\n')
}
