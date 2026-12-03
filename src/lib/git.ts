import { execFileSync } from 'child_process'

function git(workingDir: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', args, { cwd: workingDir, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
  } catch {
    return undefined
  }
}

/** The commit checked out in `workingDir`, or undefined outside a git repository. */
export function headCommit(workingDir: string): string | undefined {
  return git(workingDir, ['rev-parse', 'HEAD'])
}

/**
 * Why `workingDir` can't be built again as the build from `gitRef`, or null when HEAD is that
 * commit and nothing is changed or untracked.
 */
export function rebuildRefusal(workingDir: string, gitRef: string | null): string | null {
  if (!gitRef) {
    return 'The build has no recorded commit, so it cannot be built again. Lift the environment from the working directory instead.'
  }
  const head = headCommit(workingDir)
  if (head === undefined) {
    return `${workingDir} is not a git repository, so it cannot be checked against commit ${gitRef}.`
  }
  if (head !== gitRef) {
    return `The build was made from commit ${gitRef}, but ${head} is checked out. Check out ${gitRef} to build it again.`
  }
  const status = git(workingDir, ['status', '--porcelain'])
  if (status === undefined || status !== '') {
    return 'The working tree has changes. Commit or remove them to build the commit again.'
  }
  return null
}
