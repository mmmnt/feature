// `feat run --spec <id>`: the generated files of the spec that declares `<id>` in its `spec` header.

/** The files whose spec DECLARES `id`, compared exactly; a file that only quotes `id` (a comment, a scenario title) is not one of them. */
export function selectSpec<T extends { specId: string }>(files: T[], id: string): T[] {
  return files.filter((f) => f.specId === id);
}
