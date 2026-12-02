import { select } from '@inquirer/prompts'
import type { Command } from 'commander'

import type {
  CancelDeploymentMutation,
  CancelDeploymentMutationVariables,
  GetDeploymentQuery,
  GetDeploymentQueryVariables,
  GetDeploymentsByVersionQuery,
  GetDeploymentsByVersionQueryVariables,
  GetDeploymentVersionsQuery,
  GetDeploymentVersionsQueryVariables,
} from '../generated/graphql'
import { formatApiError, graphqlRequest } from '../lib/client'
import { addExamples, exampleOutput } from '../lib/examples'
import { selectEnvironment, selectProject } from '../lib/interactive-prompts'
import { createTable, formatDate, printError, printSuccess } from '../lib/output'
import { sanitizeTerminal } from '../lib/sanitize'
import { versionTag } from '../lib/version-tag'

const DEPLOYMENT_QUERY = /* GraphQL */ `
  query GetDeployment($id: String!) {
    deployment(id: $id) {
      id
      status
      lastMessage
      environmentId
      environmentName
      projectName
      deploymentType
      startedAt
      completedAt
    }
  }
`

const DEPLOYMENTS_BY_VERSION_QUERY = /* GraphQL */ `
  query GetDeploymentsByVersion($versionId: String!) {
    deploymentsByVersion(versionId: $versionId) {
      id
      status
      lastMessage
      environmentName
      deploymentType
      startedAt
      completedAt
    }
  }
`

const VERSIONS_QUERY = /* GraphQL */ `
  query GetDeploymentVersions($projectId: String!, $environmentId: String!) {
    versionsByProject(projectId: $projectId, environmentId: $environmentId) {
      id
      number
      gitRef
      createdAt
    }
  }
`

const CANCEL_DEPLOYMENT_MUTATION = /* GraphQL */ `
  mutation CancelDeployment($id: String!) {
    cancelDeployment(id: $id) {
      success
      message
    }
  }
`

export function registerDeploymentsCommand(program: Command): void {
  const deploymentsCmd = program.command('deployments').description('Manage deployments')

  const showCmd = deploymentsCmd
    .command('show')
    .argument('<id>', 'Deployment ID')
    .description('Show deployment details')
    .action(async (id: string) => {
      try {
        const data = await graphqlRequest<GetDeploymentQuery, GetDeploymentQueryVariables>(
          DEPLOYMENT_QUERY,
          { id }
        )

        if (!data.deployment) {
          printError(`Deployment not found: ${id}`)
          process.exit(1)
        }

        const d = data.deployment
        console.log(`\nDeployment: ${sanitizeTerminal(d.id)}`)
        console.log(`  Status:      ${sanitizeTerminal(d.status.toUpperCase())}`)
        console.log(`  Type:        ${sanitizeTerminal(d.deploymentType ?? '-')}`)
        console.log(`  Project:     ${sanitizeTerminal(d.projectName ?? '-')}`)
        console.log(`  Environment: ${sanitizeTerminal(d.environmentName ?? '-')}`)
        console.log(`  Message:     ${sanitizeTerminal(d.lastMessage ?? '-')}`)
        console.log(`  Started:     ${formatDate(d.startedAt)}`)
        console.log(`  Completed:   ${d.completedAt ? formatDate(d.completedAt) : '-'}`)
      } catch (error) {
        printError(formatApiError(error))
        process.exit(1)
      }
    })

  const listCmd = deploymentsCmd
    .command('list')
    .description('List deployments for a version')
    .option('--version <id>', 'Version ID')
    .option('--project <id>', 'Project ID (used to find version interactively)')
    .option('-e, --env <environment>', 'Environment name (used to find version interactively)')
    .action(async (options: { version?: string; project?: string; env?: string }) => {
      try {
        let versionId = options.version
        if (!versionId) {
          const projectId = options.project ?? (await selectProject())
          const environmentId = await selectEnvironment(projectId, options.env)

          const versionsData = await graphqlRequest<
            GetDeploymentVersionsQuery,
            GetDeploymentVersionsQueryVariables
          >(VERSIONS_QUERY, { projectId, environmentId })

          if (versionsData.versionsByProject.length === 0) {
            console.log('No versions found.')
            return
          }

          versionId = await select({
            message: 'Select a version:',
            choices: versionsData.versionsByProject.map((v) => ({
              name: `${versionTag(v.id, v.number)}${v.gitRef ? ` (${v.gitRef})` : ''}`,
              value: v.id,
            })),
          })
        }

        const data = await graphqlRequest<
          GetDeploymentsByVersionQuery,
          GetDeploymentsByVersionQueryVariables
        >(DEPLOYMENTS_BY_VERSION_QUERY, { versionId })
        const deployments = data.deploymentsByVersion

        if (deployments.length === 0) {
          console.log('No deployments found.')
          return
        }

        console.log(deploymentsTable(deployments))
      } catch (error) {
        printError(formatApiError(error))
        process.exit(1)
      }
    })

  const cancelCmd = deploymentsCmd
    .command('cancel')
    .argument('<id>', 'Deployment ID')
    .description('Cancel a deployment')
    .action(async (id: string) => {
      try {
        const data = await graphqlRequest<
          CancelDeploymentMutation,
          CancelDeploymentMutationVariables
        >(CANCEL_DEPLOYMENT_MUTATION, { id })

        const result = data.cancelDeployment
        if (!result.success) {
          printError(result.message ?? 'Failed to cancel deployment')
          process.exit(1)
        }

        printSuccess('Deployment cancelled successfully')
      } catch (error) {
        printError(formatApiError(error))
        process.exit(1)
      }
    })

  const listExample = {
    command: 'gantry deployments list --version v3hz7k',
    description: "List a version's deployments",
    output: exampleOutput(
      deploymentsTable([
        {
          id: 'd5mr8t',
          status: 'COMPLETE',
          lastMessage: null,
          environmentName: 'production',
          deploymentType: 'deploy',
          startedAt: '2026-11-03T12:00:00Z',
          completedAt: '2026-11-03T12:06:00Z',
        },
      ])
    ),
  }
  addExamples(deploymentsCmd, [
    listExample,
    { command: 'gantry deployments show d5mr8t', description: "Show a deployment's steps" },
  ])
  addExamples(showCmd, [
    { command: 'gantry deployments show d5mr8t', description: "Show a deployment's steps" },
  ])
  addExamples(listCmd, [
    listExample,
    {
      command: 'gantry deployments list --project p9ue62 --env staging',
      description: 'Pick the version from a project environment',
    },
  ])
  addExamples(cancelCmd, [
    { command: 'gantry deployments cancel d5mr8t', description: 'Cancel a deployment in progress' },
  ])
}

function deploymentsTable(
  deployments: GetDeploymentsByVersionQuery['deploymentsByVersion']
): string {
  const table = createTable({
    head: ['ID', 'Status', 'Type', 'Environment', 'Started', 'Completed'],
  })
  for (const d of deployments) {
    table.push([
      d.id,
      d.status.toUpperCase(),
      d.deploymentType ?? '-',
      d.environmentName ?? '-',
      formatDate(d.startedAt),
      d.completedAt ? formatDate(d.completedAt) : '-',
    ])
  }
  return table.toString()
}
