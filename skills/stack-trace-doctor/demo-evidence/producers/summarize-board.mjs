// summarize-board.mjs — top-5 protocols by TVL with chain breakdown.
// Reads the token-radar board export and prints a short summary.
// Written against the export shape documented for the radar API:
//   { protocols: [{ name, tvlUsd, chains: [...] }, ...] }
import { readFileSync } from 'node:fs';

const BOARD_PATH = '/home/hatch/workspace/makefun-token-radar/out/board.json';

function loadBoard(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function topByTvl(protocols, n) {
  return [...protocols].sort((a, b) => b.tvlUsd - a.tvlUsd).slice(0, n);
}

function summarize(board) {
  const protocols = board.protocols;
  const names = protocols.map((p) => p.name);
  const top = topByTvl(protocols, 5);
  return { count: names.length, top };
}

const board = loadBoard(BOARD_PATH);
const summary = summarize(board);
console.log(`Protocols: ${summary.count}`);
for (const p of summary.top) {
  console.log(`- ${p.name}: $${p.tvlUsd} (${p.chains.join(', ')})`);
}
