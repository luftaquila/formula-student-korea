export function createDocumentEntries({ teamStore, logger }) {
  return async function fetchEntries(year, req = null, action = "entry.fetch") {
    try {
      if (!teamStore) throw new Error("Competition team store is required");
      return teamStore.moduleEntries(year, { includeInactive: true });
    } catch (error) {
      logger.warn(req, action, { error: error.message || String(error), year });
      throw error;
    }
  };
}
