import { Array, Schema } from "effect";

export class Unavailable extends Schema.TaggedError<
  Unavailable,
  { readonly brand: unique symbol }
>()("CheckUnavailable", {
  message: Schema.String,
}) {}

export class Failure extends Schema.TaggedError<Failure, { readonly brand: unique symbol }>()(
  "CheckFailure",
  {
    message: Schema.String,
  },
) {}

export const Limit = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export class Finding extends Schema.Class<Finding, { readonly brand: unique symbol }>(
  "ReviewFinding",
)({
  file: Schema.NonEmptyString,
  line: Schema.Int.check(Schema.isGreaterThan(0)),
  rule: Schema.NonEmptyString,
  message: Schema.NonEmptyString,
  limit: Schema.optionalKey(
    Schema.Struct({
      source: Schema.NonEmptyString,
      setting: Schema.NonEmptyString,
      declared: Limit,
      personal: Limit,
    }),
  ),
}) {}

export const Outcome = Schema.TaggedUnion({
  Passed: {},
  Findings: { findings: Schema.NonEmptyArray(Finding) },
  NotApplicable: { message: Schema.String },
  Unavailable: { message: Schema.String },
  Failed: { message: Schema.String, findings: Schema.Array(Finding) },
});

export const Result = Schema.Struct({
  name: Schema.NonEmptyString,
  outcome: Outcome,
});

export type Result = typeof Result.Type;

export const completed = (name: string, findings: ReadonlyArray<Finding>) =>
  Result.make({
    name,
    outcome: Array.match(findings, {
      onEmpty: () => Outcome.cases.Passed.make({}),
      onNonEmpty: (items) => Outcome.cases.Findings.make({ findings: items }),
    }),
  });

export const notApplicable = (name: string, message: string) =>
  Result.make({ name, outcome: Outcome.cases.NotApplicable.make({ message }) });

export const unavailable = (name: string, message: string) =>
  Result.make({ name, outcome: Outcome.cases.Unavailable.make({ message }) });

export const failed = (name: string, message: string, findings: ReadonlyArray<Finding> = []) =>
  Result.make({ name, outcome: Outcome.cases.Failed.make({ message, findings }) });

export const incomplete = (name: string, error: Error) =>
  Schema.is(Unavailable)(error) ? unavailable(name, error.message) : failed(name, error.message);
