import { stripVTControlCharacters } from "node:util";
import { Array, flow, Order, pipe } from "effect";
import * as Check from "./check.ts";
import type { ReviewReport } from "./review.ts";

const byLocation: Order.Order<Check.Finding> = Order.Struct({
  file: Order.String,
  line: Order.Number,
  rule: Order.String,
});

const describeFindings = flow(
  Array.sort(byLocation),
  Array.map(({ file, line, rule, message, limit }) => {
    const text = `${file}:${line}  ${rule}\n  ${message}`;

    if (!limit) return text;

    return `${text}\n  ${limit.source} declares ${limit.setting} = ${limit.declared}; personal limit: ${limit.personal}.`;
  }),
);

const describeCheck = ({ name, outcome }: Check.Result) => {
  const { detail, findings, incomplete } = Check.Outcome.match(outcome, {
    Passed: () => ({ detail: "", findings: [], incomplete: false }),
    Findings: ({ findings }) => ({ detail: "", findings, incomplete: false }),
    NotApplicable: ({ message }) => ({ detail: message, findings: [], incomplete: false }),
    Unavailable: ({ message }) => ({ detail: message, findings: [], incomplete: true }),
    Failed: ({ message, findings }) => ({ detail: message, findings, incomplete: true }),
  });

  return {
    incomplete,
    count: findings.length,
    lines: pipe(
      describeFindings(findings),
      Array.prepend(`${name}: ${outcome._tag}${detail ? ` · ${detail}` : ""}`),
    ),
  };
};

const describeRepository = (groups: ReviewReport["repository"]) =>
  Array.match(groups, {
    onEmpty: () => [],
    onNonEmpty: (tasks) =>
      pipe(
        tasks,
        Array.map(({ source, names }) => `  ${source}: ${Array.join(names, ", ")}`),
        Array.prepend("Repository task candidates · not run"),
      ),
  });

export const summarize = ({ checks, revision, repository }: ReviewReport) => {
  const results = Array.map(checks, describeCheck);
  const count = Array.reduce(results, 0, (sum, result) => sum + result.count);
  const incomplete = Array.some(results, (result) => result.incomplete);

  return {
    count,
    incomplete,
    text: pipe(
      results,
      Array.flatMap((result) => result.lines),
      Array.appendAll(describeRepository(repository)),
      Array.prepend(`QA · personal checks only${revision ? ` · ${revision.slice(0, 10)}` : ""}`),
      Array.append(
        `${count} advisory finding${count === 1 ? "" : "s"}${incomplete ? " · incomplete" : ""}`,
      ),
      Array.join("\n"),
      stripVTControlCharacters,
    ),
  };
};
