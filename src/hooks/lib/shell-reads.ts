// The files a Bash command reads with a plain read tool or `crank-mem outline`/`unfold`, and the
// files its `git log`, `show` and `blame` ask about. A best-effort lexer, not a shell parser:
// callers filter the path candidates through ownedPath, so a stray word such as a `head -n` count
// costs nothing.

const READERS = new Set(["cat", "sed", "head", "tail", "awk", "nl"]);
/** Readers whose first non-flag word is a program, not a file. */
const PROGRAM_FIRST = new Set(["sed", "awk"]);
/** `crank-mem` subcommands whose first non-flag word, outside a `--from` value, is the file they read. */
const CODE_READERS = new Set(["outline", "unfold"]);
/** An output redirect alone, such as `>`, `2>>` or `&>`, whose target is the next word. */
const BARE_REDIRECT = /^(\d*|&)>>?$/;
/** An output redirect with its target attached, such as `>out`, `2>/dev/null` or `2>&1`. */
const ATTACHED_REDIRECT = /^(\d*|&)>/;
/** `git` subcommands that ask about a file's past. */
const HISTORY_COMMANDS = new Set(["log", "show", "blame"]);
/** Flags of `git blame` whose next word is their value, so never a file. */
const BLAME_VALUE_FLAGS = new Set([
  "-L",
  "-S",
  "--contents",
  "--date",
  "--ignore-rev",
  "--ignore-revs-file",
]);
/** The command with each heredoc body, terminator line included, removed. */
function dropHeredocs(command: string): string {
  const kept: string[] = [];
  const pending: Array<{ terminator: string; stripTabs: boolean }> = [];
  for (const line of command.split("\n")) {
    if (pending.length > 0) {
      const { terminator, stripTabs } = pending[0]!;
      if ((stripTabs ? line.replace(/^\t+/, "") : line) === terminator) pending.shift();
      continue;
    }
    kept.push(line);
    for (const m of line.matchAll(/(?<!<)<<(-?)(?!<)\s*(['"]?)([\w.-]+)\2/g))
      pending.push({ terminator: m[3]!, stripTabs: m[1] === "-" });
  }
  return kept.join("\n");
}

/** One command of a pipeline or list: its unquoted words, and whether a `|` feeds it. */
interface Segment {
  words: string[];
  piped: boolean;
}

/** Words and segments `segments` has lexed so far; `piped` is whether a `|` feeds the segment being lexed. */
interface Lexer {
  out: Segment[];
  words: string[];
  word: string;
  quote: string | null;
  piped: boolean;
}

function endWord(lx: Lexer): void {
  if (lx.word) lx.words.push(lx.word);
  lx.word = "";
}

/** Ends the segment being lexed; `piped` is whether a `|` feeds the next one. */
function endSegment(lx: Lexer, piped = false): void {
  endWord(lx);
  if (lx.words.length > 0) lx.out.push({ words: lx.words, piped: lx.piped });
  lx.words = [];
  lx.piped = piped;
}

/** Lexes the character at `i` into `lx` and returns the index of the next unread character. */
function lexChar(lx: Lexer, command: string, i: number): number {
  const c = command[i]!;
  if (lx.quote) {
    if (c === lx.quote) lx.quote = null;
    else lx.word += c;
  } else if (c === "'" || c === '"') {
    lx.quote = c;
  } else if ((c === "|" || c === "&") && command[i + 1] === c) {
    endSegment(lx);
    return i + 2;
  } else if (c === ";" || c === "\n" || c === "|") {
    endSegment(lx, c === "|");
  } else if (/\s/.test(c)) {
    endWord(lx);
  } else {
    lx.word += c;
  }
  return i + 1;
}

/** Segments split on `&&`, `||`, `;`, `|` and newlines outside quotes, each as unquoted words. */
function segments(command: string): Segment[] {
  const lx: Lexer = { out: [], words: [], word: "", quote: null, piped: false };
  for (let i = 0; i < command.length;) i = lexChar(lx, command, i);
  endSegment(lx);
  return lx.out;
}

/** The file a `crank-mem outline`/`unfold` reads: its first non-flag word outside a `--from` value. */
function codeReaderPath(args: string[]): string | undefined {
  return args.find((w, i, words) => !w.startsWith("-") && words[i - 1] !== "--from");
}

/** A reader's words with flags, redirects and each redirect's target removed. */
function readerArgs(rest: string[]): string[] {
  const args: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i]!;
    if (BARE_REDIRECT.test(w) || w === "<<" || w === "<<-" || w === "<<<") i++;
    else if (ATTACHED_REDIRECT.test(w) || w === "<" || w.startsWith("<<") || w.startsWith("-"))
      continue;
    else args.push(w);
  }
  return args;
}

/** Candidate paths the read commands in `command` name, in order. */
export function shellReadPaths(command: string): string[] {
  const paths: string[] = [];
  for (const { words } of segments(dropHeredocs(command))) {
    const [name, ...rest] = words;
    if (name === "crank-mem" && CODE_READERS.has(rest[0]!)) {
      const file = codeReaderPath(rest.slice(1));
      if (file !== undefined) paths.push(file);
    } else if (READERS.has(name!)) {
      const args = readerArgs(rest);
      paths.push(...(PROGRAM_FIRST.has(name!) ? args.slice(1) : args));
    }
  }
  return paths;
}

/** The candidate paths the words after a `git log`, `show` or `blame` name. */
function historyArgs(sub: string, args: string[]): string[] {
  if (sub === "blame")
    return readerArgs(args.filter((_, i) => !BLAME_VALUE_FLAGS.has(args[i - 1]!)));
  const dashes = args.indexOf("--");
  const after = dashes === -1 ? [] : readerArgs(args.slice(dashes + 1));
  if (sub === "log") return after;
  const revs = (dashes === -1 ? args : args.slice(0, dashes)).filter(
    (w) => !w.startsWith("-") && w.includes(":"),
  );
  return [...revs.map((w) => w.slice(w.indexOf(":") + 1)), ...after];
}

/**
 * Candidate paths the `git log`, `git show` and `git blame` commands in `command` ask about, in
 * order: the words after `--`, a `git show`'s `<rev>:<path>` words, and a `git blame`'s non-flag
 * words. Kept apart from shellReadPaths, whose paths the digest links observations to: asking
 * about a file's past reads none of its content. A command that a pipe feeds names none.
 */
export function shellHistoryPaths(command: string): string[] {
  const paths: string[] = [];
  for (const { words, piped } of segments(dropHeredocs(command))) {
    const [name, sub, ...args] = words;
    if (!piped && name === "git" && HISTORY_COMMANDS.has(sub!))
      paths.push(...historyArgs(sub!, args));
  }
  return paths;
}
