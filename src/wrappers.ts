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
  /** The position of the command that runs in the end, or of the wrapper this check stopped at. */
  index: number;
  /** Whether a `timeout` in front of it ends it after a fixed time. */
  timeLimited: boolean;
  /** Whether it stopped at a wrapper because it does not know that wrapper's arguments. */
  stopped: boolean;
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
export function wrappedCommand(
  words: string[],
  follows: (name: string) => boolean = () => true,
): WrappedCommand {
  const found: WrappedCommand = { index: 0, timeLimited: false, stopped: false };
  for (;;) {
    const name = baseName(words[found.index] ?? '');
    const wrapper = follows(name) ? commandWrappers.get(name) : undefined;
    if (!wrapper) return found;
    const next = afterWrapper(words, found.index + 1, wrapper);
    if (next === null || next.index >= words.length) return { ...found, stopped: true };
    found.index = next.index;
    found.timeLimited ||= next.timeLimited;
  }
}

function afterWrapper(
  words: string[],
  from: number,
  wrapper: Wrapper,
): Pick<WrappedCommand, 'index' | 'timeLimited'> | null {
  const options = new Map<string, string>();
  let index = afterOptions(words, from, wrapper, options);
  if (index !== null && wrapper.subcommands) {
    const start = index;
    const subcommand = wrapper.subcommands.find((names) =>
      names.every((name, offset) => words[start + offset] === name),
    );
    index = subcommand ? afterOptions(words, start + subcommand.length, wrapper, options) : null;
  }
  if (index === null) return null;
  const duration = words[index] ?? '';
  // Without a duration `timeout` fails, so it limits nothing.
  if (!wrapper.duration || !/(?:^\.?\d)|\$/u.test(duration)) return { index, timeLimited: false };
  return { index: index + 1, timeLimited: endsAfter(duration, options) };
}

/** Signals that end a command which does not handle them. Signal 0 only asks whether it runs. */
const endingSignals = /^(?:(?:SIG)?(?:HUP|INT|QUIT|ABRT|KILL|TERM)|1|2|3|6|9|15)$/iu;

/** Whether `timeout` ends the command: a duration of zero switches a limit off. */
function endsAfter(duration: string, options: Map<string, string>): boolean {
  const signal = options.get('-s') ?? options.get('--signal') ?? 'TERM';
  const killAfter = options.get('-k') ?? options.get('--kill-after') ?? '0';
  return isPositive(duration) && (endingSignals.test(signal) || isPositive(killAfter));
}

function isPositive(duration: string): boolean {
  return /^\d+(?:\.\d+)?[smhd]?$/u.test(duration) && Number.parseFloat(duration) > 0;
}

/**
 * The position after a wrapper's options, or null when one of them is not known. Collects the
 * values of the options it passes.
 */
function afterOptions(
  words: string[],
  from: number,
  { flags = [], values = [], assignments = false }: Wrapper,
  options: Map<string, string>,
): number | null {
  let index = from;
  while (index < words.length) {
    const word = words[index] ?? '';
    const [option, value] = joinedValue(word, values);
    if (word === '--') return index + 1;
    if (flags.includes(word) || (assignments && /^[A-Za-z_]\w*=/u.test(word))) {
      index += 1;
    } else if (values.includes(option)) {
      options.set(option, value ?? words[index + 1] ?? '');
      index += value === null ? 2 : 1;
    } else {
      return word.startsWith('-') ? null : index;
    }
  }
  return index;
}

/** Splits `--signal=KILL` or `-sKILL`; the value is null when it is not joined to the option. */
function joinedValue(word: string, values: string[]): [option: string, value: string | null] {
  const split = word.startsWith('--') ? word.indexOf('=') : 2;
  if (split < 2 || word.length <= split || values.includes(word)) return [word, null];
  const option = word.slice(0, split);
  if (!values.includes(option)) return [word, null];
  return [option, word.slice(word.startsWith('--') ? split + 1 : split)];
}
