/** Test set-up helper: repositories no longer create their schema implicitly, so tests migrate explicitly. */
export const migrated = async (repository) => {
  await repository.migrate();
  return repository;
};
