/** Retry a known result before checking for more work. The persisted in-flight
 * marker still protects against duplicates if the process exits during a storage failure.
 */
export function subscriptionSettlement() {
  let pending: (() => boolean) | undefined;

  function flush(): boolean {
    if (pending && !pending()) return false;
    pending = undefined;
    return true;
  }

  return {
    flush,
    save(write: () => boolean) {
      pending = write;
      flush();
    },
  };
}
