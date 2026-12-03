import type { Command } from 'commander'

const sectionsByCommand = new WeakMap<Command, string>()

/** Record the public API reference section a command uses, by its slug, for the docs reference. */
export function setApiSection(command: Command, section: string | null): void {
  if (section !== null) sectionsByCommand.set(command, section)
}

export function commandApiSection(command: Command): string | null {
  return sectionsByCommand.get(command) ?? null
}
