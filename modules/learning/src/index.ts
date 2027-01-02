// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
export * from "./types.ts";
export { combinedSensitivity, exclusionOf, isLearningSpace, learningSpace, type SpaceChoice } from "./classify.ts";
export { keyDigest, experienceIdFor, sqlKeyDigest, OWNER_CORRECTION_SOURCE } from "./ids.ts";
export { taskOutcome, toolOutcome, SITUATION_OUTCOME } from "./outcome.ts";
export { identFeature } from "./features.ts";
export { erasedSince, readErasureCutoffs, type ErasureCutoffs } from "./erasure-cutoffs.ts";
export { retentionWindows, purgeExpiredExperiences, OWNER_DECISION_WINDOW_DAYS, MARK_GRACE_DAYS, type PurgeDeps, type PurgeResult } from "./retention.ts";
export { runExperienceProjection, DEFAULT_BATCH, type ProjectorDeps } from "./projector.ts";
export { jobMarkedRestrictedSql, type ContentVerdicts } from "./restricted-jobs.ts";
export { HINDSIGHT_WINDOW_DAYS } from "./missed.ts";
export { correctExperience, type CorrectActor, type CorrectDeps, type CorrectResult, type CorrectionAppend, type CorrectionAppendResult, type CorrectionTarget } from "./correction.ts";
export {
  experienceStats,
  forgetExperience,
  getExperience,
  isExperienceId,
  listExperiences,
  parseListFilter,
  LIST_LIMIT_DEFAULT,
  LIST_LIMIT_MAX,
  type ExperienceDetail,
  type ExperienceRecord,
  type ExperienceStats,
  type ForgetDeps,
  type ForgetResult,
  type ListFilter
} from "./owner-view.ts";
