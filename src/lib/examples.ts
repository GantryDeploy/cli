import { stripVTControlCharacters } from 'util'

import type { Command } from 'commander'

export interface CommandExample {
  command: string
  description: string
  /** What the command prints, without colour. Only on read-only commands with predictable output. */
  output?: string
}

const examplesByCommand = new WeakMap<Command, CommandExample[]>()

/** Show `examples` under "Examples:" in the command's `--help`, and record them for the docs reference. */
export function addExamples(command: Command, examples: CommandExample[]): Command {
  examplesByCommand.set(command, examples)
  return command.addHelpText(
    'after',
    [
      '',
      'Examples:',
      ...examples.flatMap(({ command: line, description }) => [
        `  ${description}:`,
        `    $ ${line}`,
      ]),
    ].join('\n')
  )
}

export function commandExamples(command: Command): CommandExample[] {
  return examplesByCommand.get(command) ?? []
}

/** Text a command writes to the terminal, as an example's `output`: no escape codes, no trailing blank lines. */
export function exampleOutput(printed: string): string {
  return stripVTControlCharacters(printed).replace(/\s+$/, '')
}
