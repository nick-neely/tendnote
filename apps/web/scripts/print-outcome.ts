/**
 * Ends an operator command: prints its outcome as JSON and exits 0, or prints
 * the error message and exits 1.
 */
export function printOutcome(command: Promise<unknown>): void {
  command.then(
    (result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
