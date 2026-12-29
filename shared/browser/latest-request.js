// One instance per independently replaceable result. The returned predicate
// also works across a second await, e.g. parsing a response or opening a file.
export function createLatestRequest() {
  let revision = 0;
  function invalidate() {
    revision++;
  }
  function begin() {
    const mine = ++revision;
    return () => revision === mine;
  }
  return { begin, invalidate };
}
