import { Array, Effect, Filter, Schema } from "effect";
import * as Changes from "./changes.ts";
import * as Check from "./check.ts";
import * as Repository from "./repository.ts";
import * as Rust from "./rust.ts";
import * as TypeScript from "./typescript.ts";

const ReviewReport = Schema.Struct({
  revision: Schema.optionalKey(Schema.NonEmptyString),
  checks: Schema.NonEmptyArray(Check.Result),
  repository: Schema.Array(Repository.Candidates),
});

export type ReviewReport = typeof ReviewReport.Type;

type ApproveBuild = (root: string) => Effect.Effect<boolean>;

const scope = "Working diff";

const isRust = Filter.tagged<Changes.SourceChange>()("Rust");

const runChecks = Effect.fnUntraced(function* (
  root: string,
  files: ReadonlyArray<Changes.SourceChange>,
  approve: ApproveBuild,
) {
  const [rust, typescript] = Array.partition(files, isRust);

  const cargo = yield* Array.match(rust, {
    onEmpty: () => Effect.succeed(Array.empty<Check.Result>()),
    onNonEmpty: (changes) =>
      Rust.review(root, changes, approve).pipe(
        Effect.catch((error) => Effect.succeed([Check.incomplete("Clippy", error)])),
      ),
  });

  const syntax = yield* Array.match(typescript, {
    onEmpty: () => Effect.succeed(Array.empty<Check.Result>()),
    onNonEmpty: (changes) =>
      TypeScript.review(root, changes).pipe(
        Effect.match({
          onFailure: (error) => [Check.incomplete("TypeScript / Effect", error)],
          onSuccess: (result) => [result],
        }),
      ),
  });

  const checks = Array.appendAll(cargo, syntax);

  return Array.isArrayNonEmpty(checks)
    ? checks
    : Array.of(Check.notApplicable(scope, "No added or modified Rust or TypeScript lines."));
});

/** Review the working diff only. No project build is permitted by default. */
export const review = Effect.fn("qa.review")(
  function* (cwd: string, approve: ApproveBuild = () => Effect.succeed(false)) {
    const checkout = yield* Changes.findRoot(cwd);
    const before = yield* Changes.snapshot(checkout);
    const personal = yield* runChecks(checkout.root, before.files, approve);
    const { candidates, failures } = yield* Repository.discover(checkout.root);
    const after = Array.isArrayEmpty(before.files) ? before : yield* Changes.snapshot(checkout);

    if (after.revision !== before.revision) {
      const stale = Check.failed(scope, "The diff changed during review. Run QA again.");

      return ReviewReport.make({ checks: [stale], repository: [] });
    }

    return ReviewReport.make({
      revision: before.revision,
      checks: Array.appendAll(personal, failures),
      repository: candidates,
    });
  },
  Effect.catch((error) =>
    Effect.succeed(ReviewReport.make({ checks: [Check.incomplete(scope, error)], repository: [] })),
  ),
);
