import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

// The standalone installer shares its destination with locally compiled binaries.
// A path or version alone must never authorize overwriting a replacement build.
const installedFile = Effect.fn("VendorInstall.fileIdentity")(function* (
  fs: FileSystem.FileSystem,
  executable: string,
) {
  const info = yield* fs.lstat(executable);
  if (info.type !== "File" || Option.isNone(info.mtime)) return undefined;
  return `${info.size}:${info.mtime.value.getTime()}:${Option.getOrElse(info.ino, () => 0n)}`;
});

export const hasVendorReceipt = Effect.fn("VendorInstall.hasReceipt")(function* (
  fs: FileSystem.FileSystem,
  executable: string,
) {
  const receipt = yield* fs.readFileString(`${executable}.t3-install`).pipe(Effect.option);
  if (Option.isNone(receipt)) return false;
  return (
    receipt.value ===
    (yield* installedFile(fs, executable).pipe(Effect.orElseSucceed(() => undefined)))
  );
});

export const recordVendorInstall = Effect.fn("VendorInstall.record")(function* (
  fs: FileSystem.FileSystem,
  executable: string,
) {
  const identity = yield* installedFile(fs, executable);
  if (!identity) return;
  const target = `${executable}.t3-install`;
  // Exclusive creation prevents a pre-existing symlink from redirecting the write.
  yield* fs.writeFileString(`${target}.new`, identity, { flag: "wx", mode: 0o600 });
  yield* fs
    .rename(`${target}.new`, target)
    .pipe(Effect.onError(() => fs.remove(`${target}.new`).pipe(Effect.ignore)));
});
