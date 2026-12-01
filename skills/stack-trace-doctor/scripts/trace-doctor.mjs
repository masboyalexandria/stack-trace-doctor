#!/usr/bin/env node
// trace-doctor.mjs — deterministic stack-trace parser for JS/TS (V8) and Python.
// Zero dependencies. No network. Node 22+.
// Usage: node trace-doctor.mjs <trace-file> [--json]
//        cat trace.txt | node trace-doctor.mjs [--json]
// Exit codes: 0 = parsed, 2 = unparseable (or input unreadable).

import { readFileSync } from 'node:fs';

const VERSION = '1.0.0';

// ---------------------------------------------------------------------------
// Common-cause table. Deterministic: patterns are tried in table order;
// the first (most specific) match supplies the ranked causes. A pattern
// matches on error type AND message. When nothing matches, the tool says so
// and returns only frame evidence — it never invents a cause.
// ---------------------------------------------------------------------------
const PATTERNS = [
  {
    id: 'js-typeerror-read-undefined',
    language: 'javascript',
    errorType: /^TypeError$/,
    message: /Cannot read properties of undefined \(reading '([^']+)'\)/,
    causes: [
      {
        cause: "The value is undefined at access time — most often a missing key/field on the object, or data that has not loaded yet (async race).",
        check: "Log the object right before this line (console.log(JSON.stringify(obj, null, 2))) and compare its keys with what the code expects.",
        fix: "Use the correct key, or guard the access: `obj?.prop?.map(...)` / `if (!obj?.prop) return;` and await the load before use.",
      },
      {
        cause: "A function returned undefined where the caller expected data (missing return, or an early return on an error path).",
        check: "Open the function that produced this value and check every return path returns the expected shape.",
        fix: "Return the data on all paths, or throw a descriptive error instead of silently returning undefined.",
      },
      {
        cause: "An API/response shape changed (renamed or nested field) so the old property path no longer exists.",
        check: "Print the raw response keys (Object.keys(data)) and diff them against the property path in the code.",
        fix: "Update the property path to the current shape, and add a shape check at the boundary where the response enters your code.",
      },
    ],
  },
  {
    id: 'js-typeerror-read-null',
    language: 'javascript',
    errorType: /^TypeError$/,
    message: /Cannot read properties of null \(reading '([^']+)'\)/,
    causes: [
      {
        cause: "The value is explicitly null — a lookup found nothing (e.g. querySelector, Map.get, database find, JSON field set to null).",
        check: "Log the value's source: which call produced null, and what input it received.",
        fix: "Handle the not-found case explicitly (fallback value, early return, or a clearer error) instead of dereferencing null.",
      },
      {
        cause: "State was reset or not yet initialized (component state, cache entry, session) when this code ran.",
        check: "Trace where the value is assigned and whether this code can run before that assignment.",
        fix: "Initialize with a safe default or gate execution until the value is set.",
      },
    ],
  },
  {
    id: 'js-typeerror-not-a-function',
    language: 'javascript',
    errorType: /^TypeError$/,
    message: /([\w$.]+) is not a function/,
    causes: [
      {
        cause: "The property exists but is not callable — wrong import shape (default vs named export), or the value was overwritten by data.",
        check: "Log `typeof` the value and inspect the module's exports (named vs default) at the import site.",
        fix: "Fix the import to match the export style (`import x from` vs `import { x } from`), or rename the colliding variable.",
      },
      {
        cause: "A library version changed its API (method renamed/removed) after an upgrade.",
        check: "Check the installed version in package.json against the library's changelog for that method.",
        fix: "Use the current method name, or pin the version the code was written against.",
      },
    ],
  },
  {
    id: 'js-typeerror-not-iterable',
    language: 'javascript',
    errorType: /^TypeError$/,
    message: /([\w$.]+) is not iterable|object is not iterable/,
    causes: [
      {
        cause: "Code spreads or iterates a value that is an object, null, or undefined instead of an array/iterable.",
        check: "Log the value and its type right before the spread/for..of; confirm whether the API returns an object wrapper (e.g. { items: [...] }).",
        fix: "Iterate the actual array property, or normalize first: `const list = Array.isArray(v) ? v : v?.items ?? [];`",
      },
    ],
  },
  {
    id: 'js-reference-not-defined',
    language: 'javascript',
    errorType: /^ReferenceError$/,
    message: /([\w$]+) is not defined/,
    causes: [
      {
        cause: "The name was never declared in this scope — typo, missing import, or use before declaration (TDZ for let/const).",
        check: "Search the file for the declaration/import of that exact name; check spelling and scope.",
        fix: "Add the missing import/declaration, fix the typo, or move the declaration above its first use.",
      },
      {
        cause: "Browser-only or Node-only global used in the wrong environment (e.g. `window` in Node, `process` in a browser bundle).",
        check: "Confirm which runtime executes this file and whether that global exists there.",
        fix: "Guard with `typeof window !== 'undefined'` or use the environment-appropriate API.",
      },
    ],
  },
  {
    id: 'js-module-not-found-cjs',
    language: 'javascript',
    errorType: /^Error$/,
    message: /Cannot find module '([^']+)'/,
    causes: [
      {
        cause: "The package is not installed in this project (no node_modules entry), or dependencies were never installed after cloning.",
        check: "Look for the package in package.json dependencies and in node_modules; run `npm ls <package>` (or your package manager's equivalent).",
        fix: "Run `npm install` (installs everything in package.json) or `npm install <package>` to add it.",
      },
      {
        cause: "Wrong relative path in a local require/import (file moved, renamed, or wrong number of ../ segments).",
        check: "Resolve the path by hand from the requiring file's directory and confirm the target file exists with that exact name and extension.",
        fix: "Correct the relative path; in ESM include the file extension (e.g. './util.js').",
      },
    ],
  },
  {
    id: 'js-module-not-found-esm',
    language: 'javascript',
    errorType: /^Error$/,
    message: /Cannot find package '([^']+)'|ERR_MODULE_NOT_FOUND/,
    causes: [
      {
        cause: "The package is not installed, or is installed in a different directory than the one Node resolves from (monorepo/workspace root mismatch).",
        check: "Run the script from the project root and confirm node_modules/<package> exists there; check workspace config.",
        fix: "Install from the project root (`npm install <package>`), or run the script from the directory that owns the dependency.",
      },
      {
        cause: "ESM import of a local file without its extension, or a package that only ships CommonJS entry points Node cannot resolve as ESM.",
        check: "Check the import specifier: local ESM imports need the extension; check the package's \"exports\"/\"type\" fields.",
        fix: "Add the extension ('./util.js'), or import the package's documented ESM entry / use createRequire for CJS-only packages.",
      },
    ],
  },
  {
    id: 'js-syntax-json',
    language: 'javascript',
    errorType: /^SyntaxError$/,
    message: /Unexpected end of JSON input|is not valid JSON|Unexpected token .* in JSON/,
    causes: [
      {
        cause: "JSON.parse received an empty string or a non-JSON body (often an HTML error page or a truncated response).",
        check: "Log the raw text and its length before parsing; check the HTTP status that produced it.",
        fix: "Check `response.ok` and content type before parsing; handle empty bodies explicitly.",
      },
      {
        cause: "A JSON file on disk is truncated or hand-edited into invalid JSON.",
        check: "Validate the file with `node -e \"JSON.parse(require('fs').readFileSync('file','utf8'))\"` and inspect around the reported position.",
        fix: "Repair or regenerate the file; write JSON via JSON.stringify instead of string concatenation.",
      },
    ],
  },
  {
    id: 'js-range-stack-overflow',
    language: 'javascript',
    errorType: /^RangeError$/,
    message: /Maximum call stack size exceeded/,
    causes: [
      {
        cause: "Unbounded recursion: a function calls itself (directly or in a cycle) without a terminating base case.",
        check: "Look at the repeating frame names in the trace — the cycle is the recursion loop; find the missing base case.",
        fix: "Add/fix the base case, or rewrite the recursion as a loop with an explicit stack.",
      },
      {
        cause: "A getter/setter or proxy trap that triggers itself (e.g. a setter assigning to itself).",
        check: "Inspect the property definition named in the repeating frames for self-reference.",
        fix: "Store the value in a separate backing field (e.g. `this._x`) inside the accessor.",
      },
    ],
  },
  {
    id: 'js-econnrefused',
    language: 'javascript',
    errorType: /^Error$/,
    message: /ECONNREFUSED|connect ECONNREFUSED/,
    causes: [
      {
        cause: "Nothing is listening on that host:port — the target service (database, API, dev server) is down or was never started.",
        check: "Try connecting manually (curl the URL / check the service process) and confirm the port in the error matches the service's actual port.",
        fix: "Start the service, or correct the host/port in your config/connection string.",
      },
      {
        cause: "Wrong host for the environment (e.g. `localhost` inside a container, where the service lives on another host).",
        check: "Compare the host in the connection string with where the service actually runs in this environment.",
        fix: "Use the correct host name for the environment (service name in compose, host.docker.internal, or the deployed URL).",
      },
    ],
  },
  {
    id: 'js-eaddrinuse',
    language: 'javascript',
    errorType: /^Error$/,
    message: /EADDRINUSE/,
    causes: [
      {
        cause: "Another process already holds that port — usually a previous run of the same server that never exited.",
        check: "Find the holder: `lsof -i :<port>` (macOS/Linux) or `netstat -ano | findstr <port>` (Windows).",
        fix: "Stop the old process, or start this server on a different port (PORT env var).",
      },
    ],
  },
  {
    id: 'js-enoent',
    language: 'javascript',
    errorType: /^Error$/,
    message: /ENOENT/,
    causes: [
      {
        cause: "The file path does not exist relative to the process working directory — paths resolve from where Node was launched, not from the script's folder.",
        check: "Print process.cwd() and the resolved absolute path; confirm the file exists there.",
        fix: "Build the path from the script location (import.meta.url / __dirname) instead of the working directory, or correct the path.",
      },
      {
        cause: "The file is generated by a build step that has not run, or is git-ignored and absent in this checkout.",
        check: "Check whether the file is in git (git ls-files) and whether a build/codegen step produces it.",
        fix: "Run the build step, or commit/provide the file the code expects.",
      },
    ],
  },
  {
    id: 'py-keyerror',
    language: 'python',
    errorType: /^KeyError$/,
    message: /.*/,
    causes: [
      {
        cause: "The dictionary does not contain that key — field-name mismatch (e.g. code expects 'tvl', data provides 'tvl_usd') or an optional field is absent in this record.",
        check: "Print the dict's keys at the failing line (print(sorted(d.keys()))) and compare with the key in the code.",
        fix: "Use the actual key name, or use d.get('key', default) when the field is genuinely optional.",
      },
      {
        cause: "The data shape changed upstream (API/JSON schema renamed or nested the field).",
        check: "Inspect one raw record end-to-end and diff its structure against what the code assumes.",
        fix: "Update the access path to the current schema and validate the shape once at load time.",
      },
    ],
  },
  {
    id: 'py-attribute-none',
    language: 'python',
    errorType: /^AttributeError$/,
    message: /'NoneType' object has no attribute '([^']+)'/,
    causes: [
      {
        cause: "A lookup returned None (dict.get with a missing key, a find/search with no match, a function with no return) and the code used it as an object.",
        check: "Print the value and trace which call produced None; check that call's inputs.",
        fix: "Handle the None case explicitly (default, skip, or raise a clearer error) before using the attribute.",
      },
    ],
  },
  {
    id: 'py-typeerror-none-subscript',
    language: 'python',
    errorType: /^TypeError$/,
    message: /'NoneType' object is not subscriptable|object is not subscriptable/,
    causes: [
      {
        cause: "Code indexes into None — an earlier .get()/search returned None, or JSON null flowed into a place expecting a dict/list.",
        check: "Print the value being indexed and the record it came from; find where None entered.",
        fix: "Guard with `if value is None: ...` or supply a default at the source (e.g. `d.get('k') or {}`).",
      },
    ],
  },
  {
    id: 'py-zerodivision',
    language: 'python',
    errorType: /^ZeroDivisionError$/,
    message: /.*/,
    causes: [
      {
        cause: "The denominator is zero for this record — a count/total that can legitimately be 0 (empty list, zero volume, no elapsed time).",
        check: "Print numerator and denominator for the failing record; confirm whether 0 is valid input or a sign of missing data.",
        fix: "Guard the division (`x / y if y else 0`) and decide what 0-denominator should mean for the result.",
      },
    ],
  },
  {
    id: 'py-indexerror',
    language: 'python',
    errorType: /^IndexError$/,
    message: /list index out of range|index out of range/,
    causes: [
      {
        cause: "Index computed from a different (longer) sequence, or the list is shorter than assumed — often an empty result set.",
        check: "Print len(seq) and the index at the failing line; check whether the sequence can be empty here.",
        fix: "Check bounds before indexing, or iterate with enumerate/zip instead of manual indexes.",
      },
    ],
  },
  {
    id: 'py-filenotfound',
    language: 'python',
    errorType: /^FileNotFoundError$/,
    message: /.*/,
    causes: [
      {
        cause: "The path does not exist relative to the current working directory — scripts resolve relative paths from where they are launched.",
        check: "Print os.getcwd() and os.path.abspath(path); confirm the file is really there.",
        fix: "Build paths from the script location (pathlib.Path(__file__).parent) or pass the correct path.",
      },
    ],
  },
  {
    id: 'py-module-not-found',
    language: 'python',
    errorType: /^(ModuleNotFoundError|ImportError)$/,
    message: /.*/,
    causes: [
      {
        cause: "The package is not installed in the active interpreter/virtualenv, or the script runs under a different Python than the one packages were installed into.",
        check: "Run `python -c \"import sys; print(sys.executable)\"` and `pip list` with that same interpreter.",
        fix: "Install into the active environment (`pip install <package>`) or activate the right virtualenv first.",
      },
      {
        cause: "A local module shadows or hides the import (file named like a stdlib module, or script run from the wrong directory).",
        check: "Print sys.path and look for a local file with the same name as the imported module.",
        fix: "Rename the shadowing file, or run from the project root so local imports resolve as intended.",
      },
    ],
  },
  {
    id: 'py-valueerror',
    language: 'python',
    errorType: /^ValueError$/,
    message: /invalid literal|too many values to unpack|not enough values to unpack/,
    causes: [
      {
        cause: "Input data does not match the expected format (non-numeric text passed to int()/float(), or a row with the wrong number of fields).",
        check: "Print the exact offending value (repr) at the failing line and compare with the expected format.",
        fix: "Validate/clean the input at the boundary, or parse defensively with try/except and a clear error message.",
      },
    ],
  },
  {
    id: 'py-nameerror',
    language: 'python',
    errorType: /^NameError$/,
    message: /name '([^']+)' is not defined/,
    causes: [
      {
        cause: "The name was never defined in this scope — typo, missing import, or a variable only assigned inside a branch that did not run.",
        check: "Search the file for the assignment/import of that exact name and the branch conditions around it.",
        fix: "Add the missing import/assignment, fix the typo, or initialize the variable before the branch.",
      },
    ],
  },
  {
    id: 'py-recursion',
    language: 'python',
    errorType: /^RecursionError$/,
    message: /.*/,
    causes: [
      {
        cause: "Unbounded recursion: the function calls itself without reaching a base case (or the input is deeply nested, e.g. cyclic JSON).",
        check: "Look at the repeating frame names in the traceback to find the cycle and its missing base case.",
        fix: "Add/fix the base case, guard against cycles with a seen-set, or rewrite as an explicit loop/stack.",
      },
    ],
  },
  {
    id: 'py-connection-refused',
    language: 'python',
    errorType: /^(ConnectionRefusedError|ConnectionError)$/,
    message: /.*/,
    causes: [
      {
        cause: "Nothing accepted the connection at that host:port — the target service is down, or the port/host in config is wrong.",
        check: "Try the same host:port manually (curl/telnet) and confirm the service process is running.",
        fix: "Start the service or correct the host/port in config; add a retry with backoff if the service is expected to flap.",
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// JS / V8 parsing
// ---------------------------------------------------------------------------
function classifyJsFile(file) {
  if (!file) return 'internal';
  if (file.startsWith('node:') || file.includes('node:internal')) return 'internal';
  if (file === '<anonymous>' || file === 'native') return 'internal';
  if (file.includes('/node_modules/') || file.includes('\\node_modules\\')) return 'library';
  if (/^(internal|node:)/.test(file)) return 'internal';
  return 'user';
}

function parseJsFrames(lines) {
  const frames = [];
  // at [async] fn (file:line:col)  |  at file:line:col
  const withFn = /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/;
  const bare = /^\s*at\s+(.+):(\d+):(\d+)\s*$/;
  for (const raw of lines) {
    let m = raw.match(withFn);
    if (m) {
      const file = m[2];
      frames.push({
        function: m[1],
        file,
        line: Number(m[3]),
        column: Number(m[4]),
        kind: classifyJsFile(file),
        raw: raw.trim(),
      });
      continue;
    }
    m = raw.match(bare);
    if (m) {
      const file = m[1];
      frames.push({
        function: null,
        file,
        line: Number(m[2]),
        column: Number(m[3]),
        kind: classifyJsFile(file),
        raw: raw.trim(),
      });
    }
  }
  return frames;
}

function parseJs(text, lines) {
  const frames = parseJsFrames(lines);
  // Error header: "TypeError: msg", "Error [ERR_MODULE_NOT_FOUND]: msg", "Error: msg"
  let errorType = null;
  let message = null;
  let code = null;
  for (const line of lines) {
    const m = line.match(/^([A-Za-z]+Error|Error)(?:\s+\[([A-Z_]+)\])?:\s*(.*)$/);
    if (m && !line.trimStart().startsWith('at ')) {
      errorType = m[1];
      if (m[2]) code = m[2];
      message = m[3];
      break;
    }
  }
  const codeMatch = text.match(/^\s*code:\s*'([A-Z_]+)'/m);
  if (codeMatch) code = codeMatch[1];
  if (!errorType && frames.length === 0) return null;
  if (!errorType) {
    errorType = 'Error';
    message = message ?? '';
  }
  const counts = { total: frames.length, user: 0, library: 0, internal: 0 };
  for (const f of frames) counts[f.kind] += 1;
  const innermostUserFrame = frames.find((f) => f.kind === 'user') ?? null;
  return {
    language: 'javascript',
    errorType,
    message: message ?? '',
    code,
    frames,
    counts,
    innermostUserFrame,
    chain: null,
  };
}

// ---------------------------------------------------------------------------
// Python parsing
// ---------------------------------------------------------------------------
function classifyPyFile(file) {
  if (!file) return 'library';
  if (file.includes('site-packages')) return 'library';
  if (/python3\.\d+/.test(file) && (file.includes('/lib/') || file.includes('\\Lib\\'))) return 'library';
  if (file.startsWith('<')) return 'library';
  return 'user';
}

function parsePyBlock(blockLines) {
  const frames = [];
  const frameRe = /^\s*File "([^"]+)", line (\d+), in (.+?)\s*$/;
  for (let i = 0; i < blockLines.length; i += 1) {
    const m = blockLines[i].match(frameRe);
    if (m) {
      // Next line, if it is indented source (not another File line, not a
      // caret marker), is the source snippet.
      let source = null;
      const next = blockLines[i + 1];
      if (next && /^\s{4,}\S/.test(next) && !frameRe.test(next) && !/^\s*[\^~]+\s*$/.test(next)) {
        source = next.trim();
      }
      frames.push({
        function: m[3],
        file: m[1],
        line: Number(m[2]),
        column: null,
        kind: classifyPyFile(m[1]),
        source,
        raw: blockLines[i].trim(),
      });
    }
  }
  // Final exception line: last line shaped like "SomeError: message" or a bare name.
  let errorType = null;
  let message = '';
  for (let i = blockLines.length - 1; i >= 0; i -= 1) {
    const line = blockLines[i].trim();
    if (!line) continue;
    if (/^\s*[\^~]+\s*$/.test(line)) continue;
    const m = line.match(/^([A-Za-z_][\w.]*)\s*:\s*(.*)$/);
    if (m && !line.startsWith('File ')) {
      errorType = m[1].split('.').pop();
      message = m[2];
      break;
    }
    if (/^[A-Za-z_][\w.]*$/.test(line) && /(Error|Exception|Interrupt|Exit)$/.test(line)) {
      errorType = line.split('.').pop();
      message = '';
      break;
    }
    break; // last non-empty line is source code — no exception line in this block
  }
  return { frames, errorType, message };
}

function parsePython(text, lines) {
  if (!text.includes('Traceback (most recent call last)')) return null;
  const separators = [
    'During handling of the above exception, another exception occurred:',
    'The above exception was the direct cause of the following exception:',
  ];
  // Split into chained blocks.
  const blocks = [];
  let current = [];
  for (const line of lines) {
    if (separators.includes(line.trim())) {
      blocks.push(current);
      current = [];
    } else {
      current.push(line);
    }
  }
  blocks.push(current);
  const parsedBlocks = blocks
    .map((b) => parsePyBlock(b))
    .filter((b) => b.frames.length > 0 || b.errorType);
  if (parsedBlocks.length === 0) return null;
  const primary = parsedBlocks[parsedBlocks.length - 1];
  if (!primary.errorType && primary.frames.length === 0) return null;
  const frames = primary.frames;
  const counts = { total: frames.length, user: 0, library: 0, internal: 0 };
  for (const f of frames) counts[f.kind] += 1;
  // Python lists outermost first; innermost user frame = last user frame.
  const userFrames = frames.filter((f) => f.kind === 'user');
  const innermostUserFrame = userFrames.length ? userFrames[userFrames.length - 1] : null;
  const chain = parsedBlocks.length > 1
    ? parsedBlocks.map((b) => ({ errorType: b.errorType, message: b.message, frameCount: b.frames.length }))
    : null;
  return {
    language: 'python',
    errorType: primary.errorType ?? 'Exception',
    message: primary.message ?? '',
    code: null,
    frames,
    counts,
    innermostUserFrame,
    chain,
  };
}

// ---------------------------------------------------------------------------
// Diagnosis
// ---------------------------------------------------------------------------
function diagnose(parsed) {
  const matches = [];
  for (const p of PATTERNS) {
    if (p.language !== parsed.language) continue;
    if (!p.errorType.test(parsed.errorType)) continue;
    const haystack = parsed.code ? `${parsed.message} ${parsed.code}` : parsed.message;
    if (!p.message.test(haystack)) continue;
    matches.push(p);
  }
  // MODULE_NOT_FOUND code with a generic header still maps to the CJS pattern.
  let primary = matches[0] ?? null;
  if (!primary && parsed.language === 'javascript' && parsed.code === 'MODULE_NOT_FOUND') {
    primary = PATTERNS.find((p) => p.id === 'js-module-not-found-cjs');
  }
  if (!primary && parsed.language === 'javascript' && parsed.code === 'ERR_MODULE_NOT_FOUND') {
    primary = PATTERNS.find((p) => p.id === 'js-module-not-found-esm');
  }
  const causes = primary
    ? primary.causes.map((c, i) => ({ rank: i + 1, patternId: primary.id, ...c }))
    : [];
  return {
    matchedPattern: primary ? primary.id : null,
    matchedPatterns: matches.map((m) => m.id),
    causes,
  };
}

function frameLocation(f) {
  if (!f) return null;
  return f.column != null ? `${f.file}:${f.line}:${f.column}` : `${f.file}:${f.line}`;
}

function renderHuman(result) {
  const out = [];
  out.push(`Stack Trace Doctor v${VERSION} — ${result.language === 'python' ? 'Python' : 'JavaScript/TypeScript'} trace`);
  out.push('');
  out.push(`Error: ${result.errorType}${result.code ? ` [${result.code}]` : ''}: ${result.message}`);
  if (result.chain) {
    out.push(`Chained exceptions: ${result.chain.length} (primary below; chain: ${result.chain.map((c) => c.errorType).join(' -> ')})`);
  }
  const iuf = result.innermostUserFrame;
  if (iuf) {
    out.push(`Innermost user frame: ${iuf.function ?? '(top level)'} at ${frameLocation(iuf)}`);
    if (iuf.source) out.push(`  Source: ${iuf.source}`);
  } else {
    out.push('Innermost user frame: none found (all frames are library/internal)');
  }
  out.push(
    `Frames: ${result.counts.total} total — ${result.counts.user} user, ${result.counts.library} library, ${result.counts.internal} internal`,
  );
  out.push('');
  if (result.causes.length > 0) {
    out.push(`Ranked likely causes (pattern: ${result.matchedPattern}):`);
    for (const c of result.causes) {
      out.push(`  ${c.rank}. ${c.cause}`);
      out.push(`     Next check: ${c.check}`);
      out.push(`     Fix: ${c.fix}`);
    }
  } else {
    out.push('No known pattern matched this error — no cause is claimed. Frame evidence:');
    for (const f of result.frames) {
      out.push(`  [${f.kind}] ${f.function ?? '(top level)'} at ${frameLocation(f)}`);
    }
    out.push('Start from the innermost user frame above and inspect the values live at that line.');
  }
  out.push('');
  out.push('Note: cause ranking is pattern-based, not proof. Verify with the next check before applying a fix.');
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function readInput(argv) {
  const args = argv.slice(2);
  const json = args.includes('--json');
  const fileArg = args.find((a) => !a.startsWith('--'));
  if (fileArg) {
    return { text: readFileSync(fileArg, 'utf8'), json, source: fileArg };
  }
  return { text: readFileSync(0, 'utf8'), json, source: 'stdin' };
}

function main() {
  let input;
  try {
    input = readInput(process.argv);
  } catch (err) {
    process.stderr.write(`trace-doctor: cannot read input (${err.message})\n`);
    process.exit(2);
  }
  const lines = input.text.split(/\r?\n/);
  const parsed = parsePython(input.text, lines) ?? parseJs(input.text, lines);
  if (!parsed || (parsed.frames.length === 0 && !parsed.message && !parsed.errorType)) {
    process.stderr.write('trace-doctor: input is not a recognizable JS/TS or Python stack trace\n');
    process.exit(2);
  }
  const diag = diagnose(parsed);
  const result = {
    tool: 'stack-trace-doctor',
    version: VERSION,
    source: input.source,
    language: parsed.language,
    errorType: parsed.errorType,
    message: parsed.message,
    code: parsed.code,
    innermostUserFrame: parsed.innermostUserFrame
      ? {
          function: parsed.innermostUserFrame.function,
          file: parsed.innermostUserFrame.file,
          line: parsed.innermostUserFrame.line,
          column: parsed.innermostUserFrame.column,
          location: frameLocation(parsed.innermostUserFrame),
          source: parsed.innermostUserFrame.source ?? null,
        }
      : null,
    counts: parsed.counts,
    frames: parsed.frames.map((f) => ({
      function: f.function,
      file: f.file,
      line: f.line,
      column: f.column,
      kind: f.kind,
      location: frameLocation(f),
    })),
    chain: parsed.chain,
    matchedPattern: diag.matchedPattern,
    matchedPatterns: diag.matchedPatterns,
    causes: diag.causes,
  };
  if (input.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderHuman(result)}\n`);
  }
  process.exit(0);
}

main();
