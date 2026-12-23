#!/usr/bin/env node
// Command check for eval_harness.py. rule "parity": the named fields are equal on candidate and stock.
// rule "sweep": every file of the stock archive came back the same. rule "version": self-test output names stock's version.
import { readFileSync } from "node:fs";

const { response, args } = JSON.parse(readFileSync(0, "utf8"));
const output = response.output;

const rules = {
  parity() {
    const { candidate, stock } = output;
    const missing = args.fields.filter((field) => stock[field] === undefined);
    if (missing.length) throw new Error(`no such field: ${missing.join(", ")}`);
    const differ = args.fields.filter((field) => JSON.stringify(candidate[field]) !== JSON.stringify(stock[field]));
    return [differ.length === 0, differ.length
      ? differ.map((field) => `${field}: candidate ${JSON.stringify(candidate[field])}, stock ${JSON.stringify(stock[field])}`).join("; ")
      : `same as stock: ${args.fields.join(", ")}`];
  },

  sweep() {
    const { total, stockMatches, candidateMatches, compressed, stockCompressed, missingRequired, different } = output;
    const problems = [];
    // The floor catches an extractor that finds only part of the archive; the stock server then confirms each file.
    if (!(total >= args.floor)) problems.push(`only ${total} files in the stock archive, expected at least ${args.floor}`);
    if (stockMatches !== total) problems.push(`the measurement is wrong: stock matches ${stockMatches}/${total}`);
    if (candidateMatches !== total) problems.push(`candidate matches ${candidateMatches}/${total}, e.g. ${different.slice(0, 3).join(", ")}`);
    if (compressed !== stockCompressed) problems.push(`brotli replies: candidate ${compressed}, stock ${stockCompressed}`);
    if (missingRequired.length) problems.push(`missing: ${missingRequired.join(", ")}`);
    return [problems.length === 0, problems.join("; ") || `${candidateMatches}/${total} files identical, ${compressed} in brotli`];
  },

  version() {
    const expected = `Rust read scanner self-test passed\n${output.stockVersion}`;
    return [/^opencode v\d+\.\d+\.\d+$/.test(output.stockVersion) && output.stdout === expected,
      `expected ${JSON.stringify(expected)}, got ${JSON.stringify(output.stdout)}`];
  },
};

const [ok, reason] = rules[args.rule]();
process.stdout.write(JSON.stringify({ verdict: ok ? "pass" : "fail", reason }));
