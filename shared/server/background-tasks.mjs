// Launchers decide when to respond and record their own success/failure.
// Track the entire chain, including its final audit, until it has settled.
export function createBackgroundTasks() {
  const pending = new Set();
  function track(task) {
    pending.add(task);
    const finished = () => pending.delete(task);
    task.then(finished, finished);
    return task;
  }
  async function drain() {
    while (pending.size) await Promise.allSettled([...pending]);
  }
  return { track, drain, hasPendingTasks: () => pending.size > 0 };
}
