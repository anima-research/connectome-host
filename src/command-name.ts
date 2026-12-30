export function parseCommand(command: string): { name: string; rest: string } {
  const body = command.slice(1).trim();
  const match = /^(\S*)\s*([\s\S]*)$/.exec(body);
  return { name: match?.[1] ?? '', rest: match?.[2] ?? '' };
}

/** The commands a fleet parent's agent may always run in a child where the
 *  recipe limits it with `modules.fleet.childCommands`: those that only read,
 *  with anything after them. A new command is refused there until it's here; a
 *  new action of one listed whole isn't.
 *  `/mcp` and `/mcp list` only read too, but aren't here: they print the `env`
 *  of every server in the working directory's mcpl-servers.json, which can hold
 *  credentials. */
export const READING_COMMANDS = [
  '/help', '/status', '/usage', '/history', '/find', '/lessons', '/branches', '/tools', '/recipe',
  '/session list', '/session ls',
  '/auth status', '/fast status', '/update check',
];
/** The ones that only read when nothing follows them. */
export const READING_COMMANDS_ALONE = [
  '/session', '/auth', '/fast', '/update', '/budget', '/checkpoint', '/restore',
];
/** What `modules.fleet.childCommands` can allow besides: a command, or a
 *  command and its action, and no argument, since the agent reads the list.
 *  Not here: `/bug`, which only a person runs; `/fleet`, since nested fleets
 *  aren't supported; and what does nothing in a child: `/clear`,
 *  `/release-provider-wait` and the actions of `/update`. */
export const ALLOWABLE_COMMANDS = [
  '/puppet', '/undo', '/redo', '/checkout', '/branchto', '/newtopic', '/nudge', '/checkpoint', '/restore', '/budget',
  '/export', '/quit',
  '/fast', '/fast on', '/fast off',
  '/auth', '/auth login', '/auth refresh', '/auth recheck', '/auth token',
  '/session', '/session new', '/session switch', '/session rename', '/session delete',
  '/mcp', '/mcp list', '/mcp add', '/mcp remove', '/mcp env',
];

/** Whether `more`, the recipe's `modules.fleet.childCommands`, lets a fleet
 *  parent's agent run `command` in a child: it only reads, or it begins with
 *  the words of an entry. */
export function agentMayRunInChild(command: string, more: readonly string[]): boolean {
  const words = (line: string): string[] => {
    const { name, rest } = parseCommand(line);
    return [name, ...rest.split(/\s+/).filter(Boolean)];
  };
  const given = words(command);
  const begins = (entry: string): boolean => words(entry).every((word, i) => given[i] === word);
  return [...READING_COMMANDS, ...more].some(begins)
    || (given.length === 1 && READING_COMMANDS_ALONE.some(begins));
}

/** What `agentMayRunInChild` allows with `more`, in the words the agent reads. */
export function allowedChildCommands(more: readonly string[]): string {
  const whole = [...new Set([...READING_COMMANDS, ...more])];
  const alone = READING_COMMANDS_ALONE.filter((command) => !whole.includes(command));
  return `with anything or nothing after them: ${whole.join(', ')}` +
    (alone.length > 0 ? `. Allowed with nothing after them: ${alone.join(', ')}` : '');
}
