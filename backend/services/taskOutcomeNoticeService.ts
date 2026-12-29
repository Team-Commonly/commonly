/** Stands in for the notice, so its tests run on the code before it. */
export async function tellTaskCreator(..._args: unknown[]): Promise<boolean> {
  return true;
}
