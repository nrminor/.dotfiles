import { Effect, Predicate, Stream } from "effect";
import type { ChildProcess } from "effect/process";
import * as Check from "./check.ts";

const outputLimit = 16 * 1024 * 1024;

// Both pipes must drain concurrently. Fail rather than parse a truncated response.
const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.mapAccumEffect(
      () => 0,
      (bytes, chunk) => {
        const size = bytes + chunk.byteLength;

        if (size > outputLimit) {
          const failure = new Check.Failure({
            message: "Tool output exceeded the 16 MiB review limit.",
          });

          return Effect.fail(failure);
        }

        return Effect.succeed([size, [chunk]] as const);
      },
    ),
    Stream.decodeText(),
    Stream.mkString,
  );

export const capture = Effect.fn("qa.capture")(
  function* (command: ChildProcess.StandardCommand) {
    const child = yield* command.pipe(
      Effect.mapError((error) =>
        Predicate.isTagged(error.reason, "NotFound")
          ? new Check.Unavailable({ message: `${command.command} not found on PATH.` })
          : error,
      ),
    );

    return yield* Effect.all(
      {
        code: child.exitCode,
        stdout: collect(child.stdout),
        stderr: collect(child.stderr),
      },
      { concurrency: 3 },
    );
  },
  Effect.scoped,
  Effect.timeout("3 minutes"),
);

export const readOutput = Effect.fnUntraced(function* (command: ChildProcess.StandardCommand) {
  const { code, stdout, stderr } = yield* capture(command);

  if (code !== 0) {
    return yield* new Check.Failure({
      message: `${command.command} exited ${code}: ${stderr.trim().slice(-800)}`,
    });
  }

  return stdout;
});
