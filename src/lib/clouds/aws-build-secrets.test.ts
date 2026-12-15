import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ send: vi.fn(), clients: [] as unknown[] }))

vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: class {
    constructor(config: unknown) {
      mocks.clients.push(config)
    }
    send = mocks.send
  },
  GetSecretValueCommand: class {
    constructor(readonly input: unknown) {}
  },
}))

const { readAwsSecretDocuments } = await import('./aws-build-secrets')

const credentials = {
  accessKeyId: 'ASIAEXAMPLEKEY',
  secretAccessKey: 'session-secret',
  sessionToken: 'session-token',
}
const cmsArn = 'arn:aws:secretsmanager:eu-west-1:123456789012:secret:cms-Ab12'
const access = { credentials, secrets: [{ name: 'cms', region: 'eu-west-1', secretArn: cmsArn }] }

describe('readAwsSecretDocuments', () => {
  beforeEach(() => {
    mocks.send.mockReset()
    mocks.clients = []
  })

  it('reads each secret in its own region with the granted credentials, keeping string keys', async () => {
    mocks.send.mockResolvedValue({
      SecretString: JSON.stringify({ API_KEY: 'cms_live_7Hq2Zp4Vx9Lm3Rt8', RETRIES: 3 }),
    })

    const documents = await readAwsSecretDocuments(access)

    expect(documents).toEqual(new Map([['cms', { API_KEY: 'cms_live_7Hq2Zp4Vx9Lm3Rt8' }]]))
    expect(mocks.clients).toEqual([{ region: 'eu-west-1', credentials }])
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ input: { SecretId: cmsArn } })
  })

  it('reports a failed read without the cloud error', async () => {
    mocks.send.mockRejectedValue(new Error('AccessDeniedException: not authorized to perform'))

    await expect(readAwsSecretDocuments(access)).rejects.toThrow(
      'There was an error while reading secret cms.'
    )
  })

  it('refuses a secret that is not key-value JSON, without echoing it', async () => {
    mocks.send.mockResolvedValue({ SecretString: 'cms_live_7Hq2Zp4Vx9Lm3Rt8' })

    await expect(readAwsSecretDocuments(access)).rejects.toThrow(
      new Error('Secret cms is not a key-value secret.')
    )
  })
})
