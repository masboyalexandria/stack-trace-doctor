# Stack Trace Doctor: Find the Real Line That Broke

![logo](logo.png)

**A wall of stack trace, and no idea which line is actually yours?** Most of that wall is library and runtime noise. Stack Trace Doctor parses JS/TS and Python stack traces deterministically: it names the error, finds your innermost frame, separates your code from the noise, and ranks the likely causes — each with a concrete next check and a fix step.

No guessing: causes come from a fixed table of 23 error patterns keyed by error type and message. If nothing matches, it says so and returns the frame evidence instead of inventing a cause.

**Free.** Zero dependencies, no network, Node 22+.

## Get it on Agensi

**→ [Mas Boy's creator profile on Agensi](https://www.agensi.io/r/MASBOY?to=/creators/masboyalexandria)** — this skill is free; the direct listing link replaces this line the moment the listing goes live. The full source is open in this repo either way.

## Install

```sh
gh skill install masboyalexandria/stack-trace-doctor
npx skills add masboyalexandria/stack-trace-doctor
```

Or copy `skills/stack-trace-doctor/` into your agent's skills folder.

## Usage

```bash
# From a saved trace file
node skills/stack-trace-doctor/scripts/trace-doctor.mjs trace.txt

# From stdin — pipe a failing command straight in
node app.js 2>&1 | node skills/stack-trace-doctor/scripts/trace-doctor.mjs
python3 app.py 2>&1 | node skills/stack-trace-doctor/scripts/trace-doctor.mjs

# Machine-readable JSON evidence
node skills/stack-trace-doctor/scripts/trace-doctor.mjs trace.txt --json
```

Exit codes: `0` parsed, `2` not a recognizable JS/TS or Python trace.

## What it checks

| Input | What is extracted |
|---|---|
| JS/TS V8 traces (Node, browsers) | Error type + message, error code (e.g. `MODULE_NOT_FOUND`), every frame's function / file / line / column |
| JS frame classification | Each frame labeled `user`, `library` (node_modules), or `internal` (Node runtime); innermost user frame identified |
| Python tracebacks | Every `File "...", line N, in func` frame with its source line, final exception type + message |
| Python chained exceptions | `During handling...` / `direct cause` chains split into blocks; primary (last) exception diagnosed, full chain reported |
| Common-cause table | 23 deterministic patterns (12 JS/TS, 11 Python) keyed by error type + message, each with ranked causes, a concrete next check, and a fix step |
| `--json` evidence | Structured output: error, frames, counts, matched pattern, ranked causes — byte-stable for the same input |

Covered error families include: undefined/null property reads, "is not a function", "is not iterable", ReferenceError, MODULE_NOT_FOUND / ERR_MODULE_NOT_FOUND, invalid JSON, stack overflow, ECONNREFUSED, EADDRINUSE, ENOENT, KeyError, AttributeError on None, None subscripting, ZeroDivisionError, IndexError, FileNotFoundError, ModuleNotFoundError, ValueError, NameError, RecursionError, and connection-refused errors.

## Real proof (2 Dec 2026)

All three traces below were produced by actually running failing commands and capturing stderr verbatim — not typed by hand. The data subject is a real token-radar board export (`board.json`: 177 protocol rows, 19 fields per row). Producer scripts, raw captures, and the doctor's `--json` evidence are in `skills/stack-trace-doctor/demo-evidence/`.

| # | Trace | Frames (total/user/library/internal) | Innermost user frame | Matched pattern | Causes ranked |
|---|---|---|---|---|---|
| 1 | `TypeError: Cannot read properties of undefined (reading 'map')` — Node v24.22.1 summary script written against `{protocols:[{tvlUsd}]}`; the real export uses `{rows:[{tvl_usd}]}` | 5 / 2 / 0 / 3 | `summarize` at `summarize-board.mjs:19:27` | js-typeerror-read-undefined | 3 |
| 2 | `KeyError: 'tvl'` — Python 3.12.3 over the same export; the key is `tvl_usd`, not `tvl` | 5 / 5 / 0 / 0 | `row_tvl` at `summarize_board.py:13` | py-keyerror | 2 |
| 3 | `Error [MODULE_NOT_FOUND]: Cannot find module 'axios'` — run in a scratch directory with no `node_modules` | 9 / 1 / 0 / 8 | `fetch-prices.cjs:3:15` (the `require` line) | js-module-not-found-cjs | 2 |

**Fix verification — the ranked #1 fix was applied and re-run for each trace:**

1. Trace 1: `board.protocols` → `board.rows`, `tvlUsd` → `tvl_usd`. Re-run exit 0: "Protocols: 177", top protocol Steakhouse Financial at $2,753,981,495.
2. Trace 2: `row["tvl"]` → `row["tvl_usd"]`. Re-run exit 0: 177 protocols, total TVL $15,442,962,532.
3. Trace 3: `npm install axios` (axios 1.21.1). Re-run exit 0.

Edge cases tested: stdin piping parses correctly; non-trace input exits 2; a chained Python exception parses with the full 2-exception chain reported; an unknown custom error returns "No known pattern matched — no cause is claimed" with frame evidence only.

Tool facts: `scripts/trace-doctor.mjs` — 713 lines, 29,922 bytes, imports only `node:fs`. The shipped ZIP smoke test unzipped the package fresh and reproduced all 6 expected outputs byte-identically (see `examples/`).

## Works well with

Stack Trace Doctor tells you which line broke and why. If your app won't start at all — no trace, just a dead process or a port that never opens — start with **Project Doctor**, which checks the project itself (installs, env, ports, entry points). Once the doctor names the broken line, hand the fix to **Review Lite** for a quick sanity pass or **Code Review Pro** for a deeper review before you ship it. All three are on the [creator profile](https://www.agensi.io/r/MASBOY?to=/creators/masboyalexandria).

## Honest limits

- **Static parse only.** It reads the trace text; it does not run your code, inspect live values, or attach a debugger. The next checks tell you which value to inspect.
- **Minified JS frames need source maps** to map back to your source line numbers.
- **Cause ranking is pattern-based, not proof.** A matched pattern means "this error shape usually means X" — run the stated next check to confirm before fixing.
- **Trace text must be complete.** Truncated traces parse partially; only visible frames are reported.
- JS/TS (V8 format) and Python only. Other trace formats exit with code 2 rather than a partial guess.

## License

MIT — see [LICENSE](LICENSE). If this helped, a review on Agensi helps other builders find it.

---

Disclosure: links to Agensi on this page are affiliate links — if you sign up through them, Mas Boy may earn a commission at no extra cost to you.
