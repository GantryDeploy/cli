import type { Command } from 'commander'

import type { GetCloudsQuery, GetCloudsQueryVariables } from '../generated/graphql'
import { formatApiError, graphqlRequest } from '../lib/client'
import { addExamples, exampleOutput } from '../lib/examples'
import { createTable, formatDate, printError } from '../lib/output'

const CLOUDS_QUERY = /* GraphQL */ `
  query GetClouds {
    clouds {
      id
      name
      provider
      createdAt
    }
  }
`

export function registerCloudsCommand(program: Command): void {
  const cloudsCmd = program.command('clouds').description('Manage cloud accounts')

  const listCmd = cloudsCmd
    .command('list')
    .description('List all cloud accounts')
    .action(async () => {
      try {
        const data = await graphqlRequest<GetCloudsQuery, GetCloudsQueryVariables>(CLOUDS_QUERY)
        const { clouds } = data

        if (clouds.length === 0) {
          console.log('No cloud accounts found.')
          return
        }

        console.log(cloudsTable(clouds))
      } catch (error) {
        printError(formatApiError(error))
        process.exit(1)
      }
    })

  const listExample = {
    command: 'gantry clouds list',
    description: "List the team's cloud accounts",
    output: exampleOutput(
      cloudsTable([
        { id: 'c4xp9w', name: 'Main account', provider: 'AWS', createdAt: '2026-11-03T12:00:00Z' },
      ])
    ),
  }
  addExamples(cloudsCmd, [listExample])
  addExamples(listCmd, [listExample])
}

function cloudsTable(clouds: GetCloudsQuery['clouds']): string {
  const table = createTable({
    head: ['ID', 'Name', 'Provider', 'Created'],
  })
  for (const cloud of clouds) {
    table.push([cloud.id, cloud.name, cloud.provider.toUpperCase(), formatDate(cloud.createdAt)])
  }
  return table.toString()
}
