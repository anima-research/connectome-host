export function parseCommand(command: string): { name: string; rest: string } {
  const body = command.slice(1).trim();
  const match = /^(\S*)\s*([\s\S]*)$/.exec(body);
  return { name: match?.[1] ?? '', rest: match?.[2] ?? '' };
}

/** The commands a fleet parent's agent may run in a child whatever its recipe
 *  says: those that only read, with anything after them. A new command is
 *  refused until it's here. `/mcp list` only reads too, but isn't here: it
 *  prints the `env` of every server in the working directory's
 *  mcpl-servers.json, which can hold credentials. */
export const READING_COMMANDS = [
  '/help', '/status', '/usage', '/history', '/find', '/lessons', '/branches', '/tools', '/recipe',
  '/session list', '/session ls', '/fleet list', '/fleet ls', '/fleet status',
  '/auth status', '/fast status', '/update check',
];
/** The ones that only read when nothing follows them. */
export const READING_COMMANDS_ALONE = [
  '/session', '/fleet', '/auth', '/fast', '/update', '/budget', '/checkpoint', '/restore',
];
/** What `modules.fleet.childCommands` can allow besides: a command, or a
 *  command and its action, and no argument, since the agent reads the list.
 *  `/bug`, `/clear` and `/release-provider-wait` aren't here: only a person
 *  runs the first, the second does nothing in a child, and a child refuses
 *  its parent's third. */
export const ALLOWABLE_COMMANDS = [
  '/puppet', '/undo', '/redo', '/checkout', '/branchto', '/newtopic', '/nudge', '/checkpoint', '/restore', '/budget',
  '/export', '/quit',
  '/fast', '/fast on', '/fast off',
  '/auth', '/auth login', '/auth refresh', '/auth recheck', '/auth token',
  '/session', '/session new', '/session switch', '/session rename', '/session delete',
  '/mcp', '/mcp list', '/mcp add', '/mcp remove', '/mcp env',
  '/fleet', '/fleet stop', '/fleet restart',
  '/update', '/update install', '/update restart', '/update back',
];

/** Whether a fleet parent's agent may run `command` in a child: it only reads,
 *  or it begins with the words of an entry of `more`, the recipe's
 *  `modules.fleet.childCommands`. */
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
