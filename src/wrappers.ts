/** Finds the command that a wrapper such as `env`, `timeout` or `npx` runs. */

interface Wrapper {
  /** Options without a value. */
  flags?: string[];
  /** Options with a value, which may be joined to the option or be the next word. */
  values?: string[];
  /** Words that must follow the options for the wrapper to run a command at all. */
  subcommands?: string[][];
  /** Whether `NAME=value` words may stand in front of the command. */
  assignments?: boolean;
  /** Whether a duration stands in front of the command. */
  duration?: boolean;
}

export interface WrappedCommand {
  /** The position of the command that runs in the end. */
  index: number;
  /** The durations of the `timeout` wrappers in front of it. */
  durations: string[];
}

const npmRunner: Wrapper = {
  flags: ['-y', '--yes', '--no', '-q', '--quiet', '-s', '--silent'],
  values: ['-p', '--package', '-w', '--workspace', '--prefix', '--registry'],
};
const uvRunner: Wrapper = {
  flags: ['-q', '--quiet', '--isolated', '--no-project', '--no-sync', '--frozen', '--locked'],
  values: [
    '--from',
    '--with',
    '-p',
    '--python',
    '--extra',
    '--group',
    '--package',
    '--project',
    '--directory',
    '--env-file',
  ],
};

const commandWrappers = new Map<string, Wrapper>([
  ['bun', { subcommands: [['x']] }],
  ['bunx', { flags: ['--bun'], values: ['-p', '--package'] }],
  ['command', { flags: ['-p'] }],
  [
    'env',
    {
      flags: ['-', '-i', '--ignore-environment', '-v', '--debug'],
      values: ['-u', '--unset', '-C', '--chdir'],
      assignments: true,
    },
  ],
  ['exec', { flags: ['-c', '-l'], values: ['-a'] }],
  ['nice', { values: ['-n', '--adjustment'] }],
  ['nohup', {}],
  ['npm', { ...npmRunner, subcommands: [['exec'], ['x']] }],
  ['npx', npmRunner],
  [
    'pnpm',
    {
      flags: ['-s', '--silent', '-r', '--recursive'],
      values: ['-C', '--dir', '-F', '--filter', '--package'],
      subcommands: [['dlx'], ['exec']],
    },
  ],
  ['pnpx', { flags: ['-s', '--silent'], values: ['--package'] }],
  [
    'stdbuf',
    {
      values: ['-i', '--input', '-o', '--output', '-e', '--error'],
    },
  ],
  [
    'sudo',
    {
      flags: ['-E', '--preserve-env', '-H', '--set-home', '-n', '--non-interactive', '-S', '-k'],
      values: ['-u', '--user', '-g', '--group', '-h', '--host', '-D', '--chdir', '-p', '--prompt'],
      assignments: true,
    },
  ],
  ['time', { flags: ['-p', '-v', '-a'], values: ['-f', '-o'] }],
  [
    'timeout',
    {
      flags: ['-f', '--foreground', '-p', '--preserve-status', '-v', '--verbose'],
      values: ['-s', '--signal', '-k', '--kill-after'],
      duration: true,
    },
  ],
  ['uv', { ...uvRunner, subcommands: [['run'], ['tool', 'run']] }],
  ['uvx', uvRunner],
  [
    'xargs',
    {
      flags: ['-0', '--null', '-r', '--no-run-if-empty', '-t', '--verbose'],
      values: [
        '-n',
        '--max-args',
        '-L',
        '-P',
        '--max-procs',
        '-I',
        '-d',
        '--delimiter',
        '-a',
        '-s',
      ],
    },
  ],
  ['yarn', { flags: ['-s', '--silent'], subcommands: [['dlx'], ['exec']] }],
]);

export function baseName(word: string): string {
  return word.split('/').at(-1) ?? word;
}

/**
 * Follows the wrappers at the start of a command to the command they run. Stops at a wrapper whose
 * arguments it does not know, so the caller sees that wrapper instead of a guess.
 */
export function wrappedCommand(words: string[]): WrappedCommand {
  const found: WrappedCommand = { index: 0, durations: [] };
  for (;;) {
    const name = baseName(words[found.index] ?? '');
    const wrapper = commandWrappers.get(name);
    if (!wrapper) return found;
    const next = afterWrapper(words, found.index + 1, wrapper);
    if (next === null || next.index >= words.length) return found;
    found.index = next.index;
    if (next.duration !== null) found.durations.push(next.duration);
  }
}

function afterWrapper(
  words: string[],
  from: number,
  wrapper: Wrapper,
): { index: number; duration: string | null } | null {
  let index = afterOptions(words, from, wrapper);
  if (index !== null && wrapper.subcommands) {
    const start = index;
    const subcommand = wrapper.subcommands.find((names) =>
      names.every((name, offset) => words[start + offset] === name),
    );
    index = subcommand ? afterOptions(words, start + subcommand.length, wrapper) : null;
  }
  if (index === null) return null;
  if (!wrapper.duration) return { index, duration: null };
  const duration = words[index] ?? '';
  // Without a duration `timeout` fails, so it limits nothing.
  return /(?:^\.?\d)|\$/u.test(duration)
    ? { index: index + 1, duration }
    : { index, duration: null };
}

/** The position after a wrapper's options, or null when one of them is not known. */
function afterOptions(
  words: string[],
  from: number,
  { flags = [], values = [], assignments = false }: Wrapper,
): number | null {
  let index = from;
  while (index < words.length) {
    const word = words[index] ?? '';
    if (word === '--') return index + 1;
    if (flags.includes(word)) index += 1;
    else if (values.includes(word)) index += 2;
    else if (joinsValue(word, values)) index += 1;
    else if (assignments && /^[A-Za-z_]\w*=/u.test(word)) index += 1;
    else return word.startsWith('-') ? null : index;
  }
  return index;
}

/** `--signal=KILL` or `-sKILL`. */
function joinsValue(word: string, values: string[]): boolean {
  if (word.startsWith('--')) return values.includes(word.split('=')[0] ?? '') && word.includes('=');
  return word.length > 2 && values.includes(word.slice(0, 2));
}
