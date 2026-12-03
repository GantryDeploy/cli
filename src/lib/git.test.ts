import { execFileSync } from 'child_process'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { headCommit, rebuildRefusal } from './git'

vi.mock('child_process', () => ({ execFileSync: vi.fn() }))

const mockExec = vi.mocked(execFileSync)
const COMMIT = '9f2c1ab4e0d7c3b2a1f0e9d8c7b6a5f4e3d2c1b0'

function givenGit(outputs: { head?: string | Error; status?: string | Error }) {
  mockExec.mockImplementation(((_cmd: string, args: string[]) => {
    const output = args[0] === 'rev-parse' ? outputs.head : outputs.status
    if (output instanceof Error || output === undefined) throw output ?? new Error('not a repo')
    return Buffer.from(`${output}\n`)
  }) as unknown as typeof execFileSync)
}

describe('headCommit', () => {
  beforeEach(() => {
    mockExec.mockReset()
  })

  it('reads the checked-out commit', () => {
    givenGit({ head: COMMIT })

    expect(headCommit('/work/docs')).toBe(COMMIT)
    expect(mockExec).toHaveBeenCalledWith(
      'git',
      ['rev-parse', 'HEAD'],
      expect.objectContaining({ cwd: '/work/docs' })
    )
  })

  it('is undefined outside a git repository', () => {
    givenGit({ head: new Error('fatal: not a git repository') })

    expect(headCommit('/work/docs')).toBeUndefined()
  })
})

describe('rebuildRefusal', () => {
  beforeEach(() => {
    mockExec.mockReset()
  })

  it('allows a clean checkout of the build commit', () => {
    givenGit({ head: COMMIT, status: '' })

    expect(rebuildRefusal('/work/docs', COMMIT)).toBeNull()
  })

  it.each([
    {
      name: 'a build with no recorded commit',
      gitRef: null,
      git: { head: COMMIT, status: '' },
      message: 'The build has no recorded commit',
    },
    {
      name: 'a working directory outside git',
      gitRef: COMMIT,
      git: { head: new Error('fatal: not a git repository') },
      message: '/work/docs is not a git repository',
    },
    {
      name: 'another commit checked out',
      gitRef: COMMIT,
      git: { head: '0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e', status: '' },
      message: `The build was made from commit ${COMMIT}, but 0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e is checked out.`,
    },
    {
      name: 'a dirty working tree',
      gitRef: COMMIT,
      git: { head: COMMIT, status: ' M app/layout.tsx' },
      message: 'The working tree has changes.',
    },
  ])('refuses $name', ({ gitRef, git, message }) => {
    givenGit(git)

    expect(rebuildRefusal('/work/docs', gitRef)).toContain(message)
  })
})
