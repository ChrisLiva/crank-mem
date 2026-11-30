import * as fs from "node:fs";
import * as path from "node:path";
import { isObj, readJsonObject, type CrankConfig } from "./config.ts";
import { isProjectFile } from "./hook-io.ts";
import { isIndexableName, toPosix } from "./indexable.ts";
import { PARSE_MAX_BYTES } from "./code-db.ts";

// The code graph's file-to-file links: which indexed files a file imports,
// resolved by regex and a few stats. Never listed by `crank-mem anatomy`.

/** A file's links to other files: what it imports and, for C#, the namespaces it declares and uses. */
export interface FileLinks {
  /** Indexable files this file imports, repo-relative, in source order. */
  imports?: string[];
  namespaces?: { declares?: string[]; uses?: string[] };
}

export const TS_JS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

// A quoted specifier after `from` (import or export, on any line of a
// multi-line one), after a bare `import`, or inside `require(` / `import(`,
// in source order.
const TS_JS_SPECIFIER =
  /\bfrom\s*["'](?<from>[^"'\n]+)["']|\bimport\s*["'](?<bare>[^"'\n]+)["']|\b(?:require|import)\s*\(\s*["'](?<call>[^"'\n]+)["']\s*\)/dg;

// `from <module> import <names>` (a parenthesized list may span lines) or
// `import <modules>`, each anchored at a line start, in source order.
const PYTHON_IMPORT =
  /^[ \t]*(?:from[ \t]+(?<module>\.*[\w.]*)[ \t]+import[ \t]*(?:\((?<list>[^)]*)\)|(?<line>[^\n#]*))|import[ \t]+(?<modules>[^\n#]+))/gm;

// A quoted path after `import` (with an optional alias), or an `import ( … )`
// block whose lines each hold one optionally aliased path, in source order.
const GO_IMPORT =
  /^[ \t]*import[ \t]+(?:[\w.]+[ \t]+)?"(?<single>[^"\n]+)"|^[ \t]*import[ \t]*\((?<block>[^)]*)\)/gm;
const GO_BLOCK_LINE = /^[ \t]*(?:[\w.]+[ \t]+)?"(?<path>[^"\n]+)"/gm;
const GO_PACKAGE_MAX_FILES = 10;

// `mod <name>;` or `use <tree>;` (each optionally `pub` or `pub(…)`),
// anchored at a line start, in source order. An inline `mod x { … }` has no
// file and does not match.
const RUST_ITEM =
  /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(?:mod[ \t]+(?<mod>\w+)[ \t]*;|use[ \t]+(?<use>[^;]+);)/gm;
const RUST_MOD_ROOTS = ["mod.rs", "lib.rs", "main.rs"];

const C_EXTENSIONS = [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx"];
// A quoted `#include "<path>"`; angle includes name system headers and do not match.
const C_INCLUDE = /^[ \t]*#[ \t]*include[ \t]*"(?<path>[^"\n]+)"/gm;

// `namespace <name>` (block or file-scoped), or a `using <name>;` directive
// (optionally `global`); `using static` and `using <alias> = …` do not match.
const CS_NAMESPACE =
  /^[ \t]*namespace[ \t]+(?<declares>[\w.]+)|^[ \t]*(?:global[ \t]+)?using[ \t]+(?!static\b)(?<uses>[\w.]+)[ \t]*;/gm;

const MAX_LINKS = 50;

function firstUnique(values: string[]): string[] {
  return [...new Set(values)].slice(0, MAX_LINKS);
}

function isRelativeSpecifier(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

/** A relative specifier against the importer's directory; any other through the nearest config's aliases. */
export function resolveTsJs(rootDir: string, fromRel: string, specifier: string): string | null {
  if (isRelativeSpecifier(specifier)) {
    return resolveTsJsPath(rootDir, path.posix.join(path.posix.dirname(fromRel), specifier));
  }
  return resolveAlias(rootDir, fromRel, specifier) ?? resolveWorkspace(rootDir, specifier);
}

/** Exact path, then each extension, then `/index` + each; a `.js` path falls back to `.ts` then `.tsx`. Null outside the root. */
function resolveTsJsPath(rootDir: string, base: string): string | null {
  if (base === ".." || base.startsWith("../") || path.posix.isAbsolute(base)) return null;
  const candidates = [
    base,
    ...TS_JS_EXTENSIONS.map((ext) => base + ext),
    ...TS_JS_EXTENSIONS.map((ext) => `${base}/index${ext}`),
  ];
  const found = candidates.find((rel) => isProjectFile(rootDir, rel));
  if (found) return found;
  if (base.endsWith(".js")) {
    const stem = base.slice(0, -".js".length);
    return [`${stem}.ts`, `${stem}.tsx`].find((rel) => isProjectFile(rootDir, rel)) ?? null;
  }
  return null;
}

/** The first of `candidates` under the project root; an absolute import also tries `src/`, and the root wins. */
function pythonRootFile(rootDir: string, candidates: string[], absolute: boolean): string | null {
  for (const prefix of absolute ? ["", "src/"] : [""]) {
    const found = candidates.map((rel) => prefix + rel).find((rel) => isProjectFile(rootDir, rel));
    if (found) return found;
  }
  return null;
}

/** A dotted module path (slashes already) as `<p>.py`, else `<p>/__init__.py`. */
function resolvePythonModule(
  rootDir: string,
  modulePath: string,
  absolute: boolean,
): string | null {
  if (modulePath === "." || modulePath === ".." || modulePath.startsWith("../")) return null;
  return pythonRootFile(rootDir, [`${modulePath}.py`, `${modulePath}/__init__.py`], absolute);
}

/** Each name or module before an optional `as`, dropping comments and parentheses. */
function pythonNames(list: string): string[] {
  return list
    .replace(/#[^\n]*/g, "")
    .split(",")
    .map((item) => item.trim().split(/\s+/)[0]!)
    .filter((name) => /^[\w.]+$/.test(name));
}

/** The files an `import <modules>` line names. */
function pythonPlainTargets(rootDir: string, modules: string): string[] {
  const found: string[] = [];
  for (const name of pythonNames(modules)) {
    const rel = resolvePythonModule(rootDir, name.replaceAll(".", "/"), true);
    if (rel) found.push(rel);
  }
  return found;
}

/** A `from` module as a slash path, with leading dots resolved against `importer`'s directory. */
function pythonModuleBase(importer: string, module: string): string {
  const dots = /^\.*/.exec(module)![0].length;
  const dotted = module.slice(dots).replaceAll(".", "/");
  return dots === 0
    ? dotted
    : path.posix.join(path.posix.dirname(importer), "../".repeat(dots - 1), dotted);
}

/** Each name as a submodule of `base`, else `base` itself. */
function pythonFromTargets(
  rootDir: string,
  base: string,
  names: string,
  absolute: boolean,
): string[] {
  const found: string[] = [];
  for (const name of pythonNames(names)) {
    const submodule = path.posix.join(base, name.replaceAll(".", "/")) + ".py";
    const rel =
      pythonRootFile(rootDir, [submodule], absolute) ??
      resolvePythonModule(rootDir, base, absolute);
    if (rel) found.push(rel);
  }
  return found;
}

/** The nearest `go.mod` at or above `importer`'s directory, read once: its directory and module path. */
function goModule(rootDir: string, importer: string): { dir: string; module: string } | null {
  for (let dir = path.posix.dirname(importer); ; dir = path.posix.dirname(dir)) {
    const rel = path.posix.join(dir, "go.mod");
    if (isProjectFile(rootDir, rel)) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(rootDir, rel), "utf-8");
      } catch {
        return null;
      }
      const module = /^[ \t]*module[ \t]+"?(?<module>[^"\s]+)"?/m.exec(text)?.groups!.module;
      return module ? { dir, module } : null;
    }
    if (dir === ".") return null;
  }
}

/** Every quoted import path, single or in a block, in source order. */
function goImportPaths(content: string): string[] {
  const importPaths: string[] = [];
  for (const m of content.matchAll(GO_IMPORT)) {
    const { single, block } = m.groups!;
    if (single !== undefined) importPaths.push(single);
    else for (const line of block!.matchAll(GO_BLOCK_LINE)) importPaths.push(line.groups!.path!);
  }
  return importPaths;
}

function isDirectory(rootDir: string, rel: string): boolean {
  try {
    return fs.statSync(path.join(rootDir, rel), { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

/** The package's non-test `.go` files, sorted; `[]` outside the module, for a non-directory, or over the cap. */
function goPackageFiles(
  rootDir: string,
  mod: { dir: string; module: string },
  importPath: string,
): string[] {
  if (importPath !== mod.module && !importPath.startsWith(`${mod.module}/`)) return [];
  const pkgDir = path.posix.join(mod.dir, importPath.slice(mod.module.length));
  const abs = path.join(rootDir, pkgDir);
  if (!isDirectory(rootDir, pkgDir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return [];
  }
  const goFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith(".go") && !e.name.endsWith("_test.go"))
    .map((e) => path.posix.join(pkgDir, e.name))
    .sort();
  return goFiles.length <= GO_PACKAGE_MAX_FILES ? goFiles : [];
}

/** A module path as `<p>.rs`, else `<p>/mod.rs`. */
function resolveRustModule(rootDir: string, modulePath: string): string | null {
  return (
    [`${modulePath}.rs`, `${modulePath}/mod.rs`].find((rel) => isProjectFile(rootDir, rel)) ?? null
  );
}

const NESTING_MAX = 64;

/** Every path a use tree names, with `{a, b::c}` groups expanded and `as` aliases dropped; none past `NESTING_MAX` levels of groups. */
function rustUsePaths(tree: string, level = 0): string[][] {
  if (level > NESTING_MAX) return [];
  const text = tree.replace(/\s+as\s+\w+/g, "").replace(/\s+/g, "");
  const open = text.indexOf("{");
  if (open === -1) return [text.split("::").filter(Boolean)];
  const prefix = text.slice(0, open).split("::").filter(Boolean);
  const inner = text.slice(open + 1, text.lastIndexOf("}"));
  const branches: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "{") depth++;
    else if (inner[i] === "}") depth--;
    else if (inner[i] === "," && depth === 0) {
      branches.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  branches.push(inner.slice(start));
  return branches
    .filter((branch) => branch !== "")
    .flatMap((branch) =>
      branch === "self" ? [prefix] : rustUsePaths(branch, level + 1).map((p) => [...prefix, ...p]),
    );
}

/** The nearest directory named `src` at or above `importer`'s directory. */
function rustCrateSrc(importer: string): string | null {
  for (let dir = path.posix.dirname(importer); dir !== "."; dir = path.posix.dirname(dir)) {
    if (path.posix.basename(dir) === "src") return dir;
  }
  return null;
}

/** The directory `importer`'s `mod <name>;` children live in. */
function rustModDir(importer: string): string {
  const dir = path.posix.dirname(importer);
  const fileName = path.posix.basename(importer);
  return RUST_MOD_ROOTS.includes(fileName)
    ? dir
    : path.posix.join(dir, fileName.slice(0, -".rs".length));
}

/** The file of the longest `crate::` prefix of `segments` that resolves under `crateSrc`. */
function rustCrateTarget(rootDir: string, crateSrc: string, segments: string[]): string | null {
  if (segments[0] !== "crate") return null;
  for (let end = segments.length; end > 1; end--) {
    const rel = resolveRustModule(rootDir, path.posix.join(crateSrc, ...segments.slice(1, end)));
    if (rel) return rel;
  }
  return null;
}

function rustImports(rootDir: string, importer: string, content: string): string[] {
  const found: string[] = [];
  const modDir = rustModDir(importer);
  const crateSrc = rustCrateSrc(importer);
  for (const m of content.matchAll(RUST_ITEM)) {
    const { mod, use } = m.groups!;
    if (mod !== undefined) {
      const rel = resolveRustModule(rootDir, path.posix.join(modDir, mod));
      if (rel) found.push(rel);
      continue;
    }
    if (crateSrc === null) continue;
    for (const segments of rustUsePaths(use!)) {
      const rel = rustCrateTarget(rootDir, crateSrc, segments);
      if (rel) found.push(rel);
    }
  }
  return found;
}

function cImports(rootDir: string, importer: string, content: string): string[] {
  const found: string[] = [];
  for (const m of content.matchAll(C_INCLUDE)) {
    const include = m.groups!.path!;
    if (include.startsWith("/")) continue;
    const rel = [
      path.posix.join(path.posix.dirname(importer), include),
      path.posix.normalize(include),
    ].find((candidate) => isProjectFile(rootDir, candidate));
    if (rel) found.push(rel);
  }
  return found;
}

function csNamespaces(content: string): NonNullable<FileLinks["namespaces"]> {
  const declares: string[] = [];
  const uses: string[] = [];
  for (const m of content.matchAll(CS_NAMESPACE)) {
    if (m.groups!.declares !== undefined) declares.push(m.groups!.declares);
    else uses.push(m.groups!.uses!);
  }
  const namespaces: NonNullable<FileLinks["namespaces"]> = {};
  if (declares.length > 0) namespaces.declares = firstUnique(declares);
  if (uses.length > 0) namespaces.uses = firstUnique(uses);
  return namespaces;
}

// tsconfig.json or jsconfig.json `compilerOptions.baseUrl` and `paths`, from the nearest config at
// or above the importer. `extends` is not followed. A config is parsed once per mtime and size.
const TS_CONFIG_NAMES = ["tsconfig.json", "jsconfig.json"];
type Aliases = { baseUrl: string | null; pathsBase: string; paths: [string, string[]][] };
const parsedConfigs = new Map<string, { stamp: string; aliases: Aliases | null }>();

/** Drops `//` and block comments and trailing commas outside strings, as tsconfig allows them. */
function stripJsonc(text: string): string {
  return text
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, str?: string) => str ?? "")
    .replace(
      /("(?:\\.|[^"\\])*")|,(\s*[}\]])/g,
      (_, str?: string, close?: string) => str ?? close!,
    );
}

/** A config's aliases, `paths` resolving against `baseUrl` when set and the config's directory otherwise. */
function aliasesOf(configDir: string, options: unknown): Aliases | null {
  if (!isObj(options)) return null;
  const baseUrl =
    typeof options.baseUrl === "string" ? path.posix.join(configDir, options.baseUrl) : null;
  const paths: [string, string[]][] = [];
  if (isObj(options.paths)) {
    for (const [pattern, targets] of Object.entries(options.paths)) {
      if (Array.isArray(targets)) {
        paths.push([pattern, targets.filter((t): t is string => typeof t === "string")]);
      }
    }
  }
  if (baseUrl === null && paths.length === 0) return null;
  return { baseUrl, pathsBase: baseUrl ?? configDir, paths };
}

function readAliases(rootDir: string, rel: string): Aliases | null {
  const abs = path.join(rootDir, rel);
  try {
    const stat = fs.statSync(abs);
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    const memo = parsedConfigs.get(abs);
    if (memo?.stamp === stamp) return memo.aliases;
    const parsed: unknown = JSON.parse(stripJsonc(fs.readFileSync(abs, "utf-8")));
    const aliases = isObj(parsed)
      ? aliasesOf(path.posix.dirname(rel), parsed.compilerOptions)
      : null;
    parsedConfigs.set(abs, { stamp, aliases });
    return aliases;
  } catch {
    // Unreadable or unparsable: the config resolves nothing.
    return null;
  }
}

function nearestAliases(rootDir: string, importer: string): Aliases | null {
  for (let dir = path.posix.dirname(importer); ; dir = path.posix.dirname(dir)) {
    for (const name of TS_CONFIG_NAMES) {
      const rel = dir === "." ? name : `${dir}/${name}`;
      if (isProjectFile(rootDir, rel)) return readAliases(rootDir, rel);
    }
    if (dir === ".") return null;
  }
}

/** The text a pattern's one `*` stands for in `specifier`, or null; a pattern without `*` matches only itself. */
function patternCapture(pattern: string, specifier: string): string | null {
  const star = pattern.indexOf("*");
  if (star < 0) return pattern === specifier ? "" : null;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  const fits =
    specifier.length >= prefix.length + suffix.length &&
    specifier.startsWith(prefix) &&
    specifier.endsWith(suffix);
  return fits ? specifier.slice(prefix.length, specifier.length - suffix.length) : null;
}

/** The longest-prefix `paths` pattern's first target that resolves, else `baseUrl` + the specifier. */
function resolveAlias(rootDir: string, importer: string, specifier: string): string | null {
  const aliases = nearestAliases(rootDir, importer);
  if (aliases === null) return null;
  let best: { prefix: number; targets: string[]; capture: string } | null = null;
  for (const [pattern, targets] of aliases.paths) {
    const capture = patternCapture(pattern, specifier);
    const prefix = pattern.indexOf("*") < 0 ? pattern.length : pattern.indexOf("*");
    if (capture !== null && (best === null || prefix > best.prefix)) {
      best = { prefix, targets, capture };
    }
  }
  for (const target of best?.targets ?? []) {
    const base = path.posix.join(aliases.pathsBase, target.replace("*", best!.capture));
    const found = resolveTsJsPath(rootDir, base);
    if (found) return found;
  }
  return aliases.baseUrl === null
    ? null
    : resolveTsJsPath(rootDir, path.posix.join(aliases.baseUrl, specifier));
}

// The workspace member list is read once per set of manifest mtimes and sizes, a failed read
// included.
type Member = { dir: string; name: string; manifest: Record<string, unknown> };
const workspaceMemo = new Map<string, { stamp: string; manifests: string[]; members: Member[] }>();
const EXPORT_CONDITIONS = "types import default".split(" ");

/** One quoted or bare YAML scalar, comment and quotes dropped. */
function yamlScalar(raw: string): string | null {
  const m = /^(?:"([^"]*)"|'([^']*)'|([^\s#"'][^#]*?))\s*(?:#.*)?$/.exec(raw.trim());
  return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
}

/** The entries of a top-level `packages:` key, as an inline list or a block list that ends at the next top-level key. */
function pnpmPackages(text: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const line of text.split(/\r?\n/)) {
    const key = /^(?<name>[^\s#-][^:]*):(?<rest>.*)$/.exec(line);
    if (key) {
      inBlock = key.groups!.name === "packages";
      const inline = /^\s*\[(?<list>.*)\]\s*(?:#.*)?$/.exec(key.groups!.rest!)?.groups!.list;
      if (inBlock && inline !== undefined) {
        out.push(...inline.split(",").flatMap((item) => yamlScalar(item) ?? []));
        inBlock = false;
      }
    } else if (inBlock) {
      const entry = /^\s*-\s+(?<value>.*)$/.exec(line)?.groups!.value;
      const value = entry === undefined ? null : yamlScalar(entry);
      if (value !== null) out.push(value);
    }
  }
  return out;
}

function workspacePatterns(rootDir: string): { patterns: string[]; manifests: string[] } {
  const manifests = ["pnpm-workspace.yaml", "package.json"];
  const patterns: string[] = [];
  try {
    patterns.push(...pnpmPackages(fs.readFileSync(path.join(rootDir, manifests[0]!), "utf-8")));
  } catch {
    // No pnpm workspace file.
  }
  const workspaces = readJsonObject(path.join(rootDir, manifests[1]!))?.workspaces;
  const list = Array.isArray(workspaces)
    ? workspaces
    : isObj(workspaces) && Array.isArray(workspaces.packages)
      ? workspaces.packages
      : [];
  patterns.push(...list.filter((p): p is string => typeof p === "string"));
  return { patterns, manifests };
}

/** A glob entry as a plain directory pattern: no leading `./`, no trailing `/`. */
function memberGlob(pattern: string): string {
  return pattern.replace(/^\.\//, "").replace(/\/+$/, "");
}

/** The directories under `rootDir` holding a `package.json` that a pattern lists and no `!` pattern removes. */
function memberDirs(rootDir: string, patterns: string[]): string[] {
  const removed = patterns.filter((p) => p.startsWith("!")).map((p) => memberGlob(p.slice(1)));
  const dirs = new Set<string>();
  for (const pattern of patterns.filter((p) => !p.startsWith("!"))) {
    try {
      for (const rel of fs.globSync(`${memberGlob(pattern)}/package.json`, { cwd: rootDir })) {
        const dir = path.posix.dirname(toPosix(rel));
        if (
          dir === "." ||
          dir.split("/").some((part) => part === "node_modules" || part.startsWith("."))
        )
          continue;
        if (!removed.some((glob) => path.matchesGlob(dir, glob))) dirs.add(dir);
      }
    } catch {
      // An unreadable directory or a bad pattern lists no member.
    }
  }
  return [...dirs];
}

function manifestStamp(rootDir: string, rel: string): string {
  try {
    const stat = fs.statSync(path.join(rootDir, rel));
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

function workspaceMembers(rootDir: string): Member[] {
  const memo = workspaceMemo.get(rootDir);
  const stampOf = (manifests: string[]) =>
    manifests.map((rel) => manifestStamp(rootDir, rel)).join("|");
  if (memo && memo.stamp === stampOf(memo.manifests)) return memo.members;
  const { patterns, manifests } = workspacePatterns(rootDir);
  const members: Member[] = [];
  for (const dir of memberDirs(rootDir, patterns)) {
    const rel = `${dir}/package.json`;
    manifests.push(rel);
    const manifest = readJsonObject(path.join(rootDir, rel));
    if (manifest && typeof manifest.name === "string") {
      members.push({ dir, name: manifest.name, manifest });
    }
  }
  workspaceMemo.set(rootDir, { stamp: stampOf(manifests), manifests, members });
  return members;
}

/** The first file an `exports` target names: a string, an array's first hit, or a conditions object's `types`, `import` or `default`; none past `NESTING_MAX` levels. */
function exportsTarget(
  rootDir: string,
  dir: string,
  target: unknown,
  capture: string,
  level = 0,
): string | null {
  if (level > NESTING_MAX) return null;
  if (typeof target === "string") {
    return resolveTsJsPath(rootDir, path.posix.join(dir, target.replaceAll("*", capture)));
  }
  const nested = Array.isArray(target)
    ? target
    : isObj(target)
      ? EXPORT_CONDITIONS.filter((c) => c in target).map((c) => target[c])
      : [];
  for (const entry of nested) {
    const found = exportsTarget(rootDir, dir, entry, capture, level + 1);
    if (found) return found;
  }
  return null;
}

/** The member's `exports` entry for `subpath` (`.` or `./rest`): an exact key, else the longest single-`*` key. */
function resolveExports(rootDir: string, member: Member, subpath: string): string | null {
  const exp = member.manifest.exports;
  const table =
    isObj(exp) && Object.keys(exp).some((key) => key.startsWith(".")) ? exp : { ".": exp };
  let best: { prefix: number; key: string; capture: string } | null = null;
  for (const key of Object.keys(table)) {
    const capture = patternCapture(key, subpath);
    const prefix = key.includes("*") ? key.indexOf("*") : key.length;
    if (capture !== null && (best === null || prefix > best.prefix))
      best = { prefix, key, capture };
  }
  return best === null ? null : exportsTarget(rootDir, member.dir, table[best.key], best.capture);
}

/** A bare specifier naming a workspace member, resolved to the member's source file; null for any other. */
function resolveWorkspace(rootDir: string, specifier: string): string | null {
  let member: Member | null = null;
  for (const candidate of workspaceMembers(rootDir)) {
    const named = specifier === candidate.name || specifier.startsWith(`${candidate.name}/`);
    if (named && (member === null || candidate.name.length > member.name.length))
      member = candidate;
  }
  if (member === null) return null;
  const subpath = specifier === member.name ? "." : `./${specifier.slice(member.name.length + 1)}`;
  // Without `exports`, every subpath of the package is importable as a path under its directory.
  if (subpath !== "." && member.manifest.exports === undefined) {
    return resolveTsJsPath(rootDir, path.posix.join(member.dir, subpath));
  }
  const viaExports = resolveExports(rootDir, member, subpath);
  if (viaExports !== null || subpath !== ".") return viaExports;
  const { main } = member.manifest;
  return (
    (typeof main === "string"
      ? resolveTsJsPath(rootDir, path.posix.join(member.dir, main))
      : null) ?? resolveTsJsPath(rootDir, `${member.dir}/src/index`)
  );
}

// A braced import list (`import { a, b as c }`, `import type { … }`, or one after a default
// import) and its quoted specifier.
export const TS_JS_NAMED =
  /\bimport\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{(?<names>[^}]*)\}\s*from\s*["'](?<spec>[^"'\n]+)["']/dg;
// A re-export (`export { a, b as c }` or `export *`, each followed by a quoted specifier);
// `export * as ns` names one binding.
const TS_JS_REEXPORT =
  /\bexport\s+(?:type\s+)?(?:\{(?<names>[^}]*)\}|\*(?:\s+as\s+(?<ns>[\w$]+))?)\s*from\s*["'](?<spec>[^"'\n]+)["']/g;
// A declaration exported where it stands, or an `export { … }` list with no `from`.
const TS_JS_DECLARED =
  /\bexport\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|class|const|let|var|type|interface|enum|namespace)\s+(?<name>[\w$]+)|\bexport\s+(?:type\s+)?\{(?<list>[^}]*)\}(?!\s*from\b)/g;
const REEXPORT_HOPS = 3;

/** A module's exports as regex reads them: names it declares, names it re-exports, and its `export *` sources. */
type ModuleExports = {
  declared: Set<string>;
  named: Map<string, { spec: string; source: string }>;
  stars: string[];
};
const moduleExports = new Map<string, { stamp: string; exports: ModuleExports }>();

/** Each `a` or `a as b` of a brace list as [source name, bound name], `type` modifiers dropped. */
export function braceNames(list: string): [string, string][] {
  const out: [string, string][] = [];
  for (const item of list.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "").split(",")) {
    const m = /^\s*(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(item);
    if (m) out.push([m[1]!, m[2] ?? m[1]!]);
  }
  return out;
}

function parseExports(content: string): ModuleExports {
  const exports: ModuleExports = { declared: new Set(), named: new Map(), stars: [] };
  for (const m of content.matchAll(TS_JS_DECLARED)) {
    if (m.groups!.name) exports.declared.add(m.groups!.name);
    for (const [, bound] of braceNames(m.groups!.list ?? "")) exports.declared.add(bound);
  }
  for (const m of content.matchAll(TS_JS_REEXPORT)) {
    const { names, ns, spec } = m.groups!;
    if (ns) exports.named.set(ns, { spec: spec!, source: "*" });
    else if (names === undefined) exports.stars.push(spec!);
    for (const [source, bound] of braceNames(names ?? "")) {
      exports.named.set(bound, { spec: spec!, source });
    }
  }
  return exports;
}

/** The module's exports, or null for a file that is unreadable or longer than the symbol limit. */
function exportsOf(rootDir: string, rel: string): ModuleExports | null {
  const abs = path.join(rootDir, rel);
  try {
    const stat = fs.statSync(abs);
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    const memo = moduleExports.get(abs);
    if (memo?.stamp === stamp) return memo.exports;
    const content = fs.readFileSync(abs, "utf-8");
    if (content.length > PARSE_MAX_BYTES) return null;
    const exports = parseExports(content);
    moduleExports.set(abs, { stamp, exports });
    return exports;
  } catch {
    // Gone or unreadable since it resolved: this name links nothing more.
    return null;
  }
}

/**
 * The file declaring `name` behind `rel`, following re-exports up to `hops` more modules: `rel`
 * itself when it declares the name; for a name re-exported by name, the last module reached when
 * no deeper one declares it; null when nothing does or two `export *` sources both do.
 */
function declaringFile(rootDir: string, rel: string, name: string, hops: number): string | null {
  const exports = exportsOf(rootDir, rel);
  if (exports === null || exports.declared.has(name)) return exports ? rel : null;
  if (hops === 0) return null;
  const named = exports.named.get(name);
  if (named) {
    const next = resolveTsJs(rootDir, rel, named.spec);
    if (next === null || named.source === "*") return next;
    return declaringFile(rootDir, next, named.source, hops - 1) ?? next;
  }
  return starDeclarer(rootDir, rel, exports.stars, name, hops - 1);
}

/** The one file declaring `name` behind `rel`'s `export *` sources, or null for none or several. */
function starDeclarer(
  rootDir: string,
  rel: string,
  stars: string[],
  name: string,
  hops: number,
): string | null {
  const found = new Set<string>();
  for (const spec of stars) {
    const next = resolveTsJs(rootDir, rel, spec);
    const file = next === null ? null : declaringFile(rootDir, next, name, hops);
    if (file) found.add(file);
  }
  return found.size === 1 ? [...found][0]! : null;
}

/**
 * For each named import, keyed by its specifier's start index, the files declaring its names behind
 * the imported module's re-exports, the module itself left out.
 */
function namedThroughReexports(
  rootDir: string,
  importer: string,
  content: string,
): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const m of content.matchAll(TS_JS_NAMED)) {
    const target = resolveTsJs(rootDir, importer, m.groups!.spec!);
    if (target === null) continue;
    const files: string[] = [];
    for (const [source] of braceNames(m.groups!.names!)) {
      const file = declaringFile(rootDir, target, source, REEXPORT_HOPS);
      if (file !== null && file !== target) files.push(file);
    }
    out.set(m.indices!.groups!.spec![0], files);
  }
  return out;
}

/** One import specifier: its module text, whether the language reads it as absolute, the `from` group's start in a TS/JS file (`-1` elsewhere) and the files it resolves to. */
type Specifier = { module: string; absolute: boolean; at: number; targets: string[] };

function tsJsSpecifiers(rootDir: string, importer: string, content: string): Specifier[] {
  return [...content.matchAll(TS_JS_SPECIFIER)].map((m) => {
    const { from, bare, call } = m.groups!;
    const module = (from ?? bare ?? call)!;
    const target = resolveTsJs(rootDir, importer, module);
    return {
      module,
      absolute: !isRelativeSpecifier(module),
      at: m.indices!.groups!.from?.[0] ?? -1,
      targets: target === null ? [] : [target],
    };
  });
}

function pythonSpecifiers(rootDir: string, importer: string, content: string): Specifier[] {
  const found: Specifier[] = [];
  for (const m of content.matchAll(PYTHON_IMPORT)) {
    const { module, list, line, modules } = m.groups!;
    if (modules !== undefined) {
      for (const name of pythonNames(modules)) {
        found.push({
          module: name,
          absolute: true,
          at: -1,
          targets: pythonPlainTargets(rootDir, name),
        });
      }
    } else {
      const absolute = !module!.startsWith(".");
      found.push({
        module: module!,
        absolute,
        at: -1,
        targets: pythonFromTargets(
          rootDir,
          pythonModuleBase(importer, module!),
          list ?? line ?? "",
          absolute,
        ),
      });
    }
  }
  return found;
}

function goSpecifiers(rootDir: string, importer: string, content: string): Specifier[] {
  const importPaths = goImportPaths(content);
  const mod = importPaths.length === 0 ? null : goModule(rootDir, importer);
  if (!mod) return [];
  return importPaths.map((importPath) => ({
    module: importPath,
    absolute: true,
    at: -1,
    targets: goPackageFiles(rootDir, mod, importPath),
  }));
}

type ImportExtractor = (rootDir: string, importer: string, content: string) => string[];

function tsJsImports(rootDir: string, importer: string, content: string): string[] {
  const behind = namedThroughReexports(rootDir, importer, content);
  return tsJsSpecifiers(rootDir, importer, content).flatMap((s) =>
    s.targets.length > 0 ? [...s.targets, ...(behind.get(s.at) ?? [])] : [],
  );
}

function pythonImports(rootDir: string, importer: string, content: string): string[] {
  return pythonSpecifiers(rootDir, importer, content).flatMap((s) => s.targets);
}

function goImports(rootDir: string, importer: string, content: string): string[] {
  return goSpecifiers(rootDir, importer, content).flatMap((s) => s.targets);
}

const EXTRACTORS = new Map<string, ImportExtractor>([
  ...TS_JS_EXTENSIONS.map((ext): [string, ImportExtractor] => [ext, tsJsImports]),
  [".py", pythonImports],
  [".go", goImports],
  [".rs", rustImports],
  ...C_EXTENSIONS.map((ext): [string, ImportExtractor] => [ext, cImports]),
]);

/** The import targets of the extractor for `ext`, or `[]` for a language without one. */
function importTargets(rootDir: string, importer: string, ext: string, content: string): string[] {
  return EXTRACTORS.get(ext)?.(rootDir, importer, content) ?? [];
}

/** A relative, workspace-member, `paths`-matching or `baseUrl`-resolving specifier names this repo. */
function isInternalTsJs(rootDir: string, aliases: Aliases | null, s: Specifier): boolean {
  if (!s.absolute) return true;
  const named = workspaceMembers(rootDir).some(
    (member) => s.module === member.name || s.module.startsWith(`${member.name}/`),
  );
  if (named) return true;
  if (aliases === null) return false;
  if (aliases.paths.some(([pattern]) => patternCapture(pattern, s.module) !== null)) return true;
  return (
    aliases.baseUrl !== null &&
    resolveTsJsPath(rootDir, path.posix.join(aliases.baseUrl, s.module)) !== null
  );
}

/** True when the module's first segment is a directory or a `.py` file under the root or `src/`. */
function isInternalPython(rootDir: string, module: string): boolean {
  const first = module.split(".")[0]!;
  if (first === "") return false;
  return ["", "src/"].some(
    (prefix) =>
      isProjectFile(rootDir, `${prefix}${first}.py`) || isDirectory(rootDir, `${prefix}${first}`),
  );
}

/** `importer`'s specifiers and the test for which of them name this repo; `null` for a language `specifierShare` does not count. */
function specifiersOf(
  rootDir: string,
  importer: string,
  ext: string,
  content: string,
): { specifiers: Specifier[]; isInternal: (s: Specifier) => boolean } | null {
  if (TS_JS_EXTENSIONS.includes(ext)) {
    const aliases = nearestAliases(rootDir, importer);
    return {
      specifiers: tsJsSpecifiers(rootDir, importer, content),
      isInternal: (s) => isInternalTsJs(rootDir, aliases, s),
    };
  }
  if (ext === ".py") {
    return {
      specifiers: pythonSpecifiers(rootDir, importer, content),
      isInternal: (s) => !s.absolute || isInternalPython(rootDir, s.module),
    };
  }
  if (ext === ".go") {
    const mod = goModule(rootDir, importer);
    return {
      specifiers: goSpecifiers(rootDir, importer, content),
      isInternal: (s) =>
        mod !== null && (s.module === mod.module || s.module.startsWith(`${mod.module}/`)),
    };
  }
  return null;
}

/**
 * How many of `relPath`'s import specifiers name a file of this repo, and how many of
 * those resolve to an indexable file. TS/JS, Python and Go only; any other language, a
 * file over the parse limit and an unreadable one count nothing, and it never throws.
 */
export function specifierShare(
  rootDir: string,
  relPath: string,
  content: string,
  config: CrankConfig,
): { internal: number; resolved: number } {
  try {
    const importer = toPosix(relPath);
    const ext = path.posix.extname(importer).toLowerCase();
    if (content.length > PARSE_MAX_BYTES) return { internal: 0, resolved: 0 };
    const found = specifiersOf(rootDir, importer, ext, content);
    if (found === null) return { internal: 0, resolved: 0 };
    const specifiers = found.specifiers.filter(found.isInternal);
    const resolved = specifiers.filter((specifier) =>
      specifier.targets.some((rel) => rel !== importer && isIndexableName(rel, config)),
    );
    return { internal: specifiers.length, resolved: resolved.length };
  } catch {
    return { internal: 0, resolved: 0 };
  }
}

/**
 * The files `relPath` imports, as repo-relative paths in source order, or for
 * C# the namespaces it declares and uses. `{}` when nothing resolves.
 */
export function fileLinks(
  rootDir: string,
  relPath: string,
  content: string,
  config: CrankConfig,
): FileLinks {
  const importer = toPosix(relPath);
  if (content.length > PARSE_MAX_BYTES) return {};
  const ext = path.posix.extname(importer).toLowerCase();
  if (ext === ".cs") {
    const namespaces = csNamespaces(content);
    return Object.keys(namespaces).length > 0 ? { namespaces } : {};
  }
  const targets = importTargets(rootDir, importer, ext, content);
  const imports = firstUnique(
    targets.filter((rel) => rel !== importer && isIndexableName(rel, config)),
  );
  return imports.length > 0 ? { imports } : {};
}
