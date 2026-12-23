#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const text = (value) => typeof value === "string" && value.trim().length > 0;
const optionalText = (value) => value === null || text(value);
const keys = (value, names) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
const list = (value, check) => Array.isArray(value) && value.every(check);
const lines = (value) => Array.isArray(value) && value.length === 2 &&
  value.every(Number.isSafeInteger) && value[0] > 0 && value[1] >= value[0];
const declaration = (entry) => optionalText(entry.owner) && text(entry.name) &&
  lines(entry.lines) && text(entry.summary);
const parameter = (entry) => keys(entry, ["name", "type", "summary"]) &&
  text(entry.name) && optionalText(entry.type) && text(entry.summary);
const field = (entry) => keys(entry, ["owner", "name", "type", "lines", "summary"]) &&
  declaration(entry) && optionalText(entry.type);
const callable = (entry) => keys(entry, ["owner", "name", "lines", "summary", "parameters"]) &&
  declaration(entry) && list(entry.parameters, parameter);

export function sourceLines(source) {
  return source === "" ? [] : source.replace(/\r?\n$/, "").split(/\r?\n/);
}

export function checkFileSummary(value, sourcePath, lineCount = Infinity) {
  if (!text(sourcePath) || value?.path !== sourcePath) return "Source path does not match the assignment.";
  if (keys(value, ["path", "error"]) && text(value.error)) return null;
  if (!keys(value, ["path", "summary", "fields", "functions"]) || !text(value.summary)) {
    return "Expected the file summary or an error object.";
  }
  if (!list(value.fields, field)) return "Invalid fields inventory.";
  if (!list(value.functions, callable)) return "Invalid functions inventory.";
  if ([...value.fields, ...value.functions].some(({ lines: [, last] }) => last > lineCount)) {
    return "A declaration range extends past the end of the source file.";
  }
  return null;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [file, sourcePath, absoluteSource] = process.argv.slice(2);
    if (process.argv.length !== 5 || !file || !sourcePath || !isAbsolute(absoluteSource)) {
      throw new Error("Usage: check-file-summary.mjs <saved JSON path> <checkout-relative source path> <absolute source path>");
    }
    const value = JSON.parse(readFileSync(file, "utf8"));
    const problem = checkFileSummary(value, sourcePath) ?? value.error;
    if (problem) throw new Error(problem);
    const rangeProblem = checkFileSummary(value, sourcePath, sourceLines(readFileSync(absoluteSource, "utf8")).length);
    if (rangeProblem) throw new Error(rangeProblem);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
