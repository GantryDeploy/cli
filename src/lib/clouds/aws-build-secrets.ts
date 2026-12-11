import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager'

import type { BuildSecretAccessMutation } from '../../generated/graphql'
import type { SecretStoreValues } from '../build-secrets'
import { isRecord } from '../is-record'

type AwsBuildSecretAccess = NonNullable<BuildSecretAccessMutation['buildSecretAccess']['aws']>

function documentOf(name: string, secretString: string | undefined): Record<string, string> {
  if (secretString === undefined) throw new Error(`Secret ${name} has no value to read.`)
  let parsed: unknown
  try {
    parsed = JSON.parse(secretString)
  } catch {
    // JSON.parse quotes its input in the error, which would print part of the secret.
    throw new Error(`Secret ${name} is not a key-value secret.`)
  }
  if (!isRecord(parsed)) throw new Error(`Secret ${name} is not a key-value secret.`)
  return Object.fromEntries(
    Object.entries(parsed).flatMap(([key, value]) =>
      typeof value === 'string' ? [[key, value]] : []
    )
  )
}

/** Each granted secret's key-value document from AWS Secrets Manager, by slug. */
export async function readAwsSecretDocuments(
  access: AwsBuildSecretAccess
): Promise<SecretStoreValues> {
  const documents: SecretStoreValues = new Map()
  for (const secret of access.secrets) {
    const client = new SecretsManagerClient({
      region: secret.region,
      credentials: access.credentials,
    })
    let secretString: string | undefined
    try {
      const response = await client.send(new GetSecretValueCommand({ SecretId: secret.secretArn }))
      secretString = response.SecretString
    } catch {
      throw new Error(`There was an error while reading secret ${secret.name}.`)
    }
    documents.set(secret.name, documentOf(secret.name, secretString))
  }
  return documents
}
