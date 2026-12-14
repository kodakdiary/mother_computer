// 三つの運営判断の根拠を独立に確認する。実機の有効化は Scheduler の証跡、確定は score-all の入力検査でも制御する。
const MERGE_REQUIREMENTS = [
  'sourceIntegrated', 'requiredTestsPassed', 'noRequiredFeatureLost', 'securityChecksPassed',
  'repositoryMergeRequirementsMet',
] as const;
const LOAD_REQUIREMENTS = [
  'productionInfrastructureVerified', 'productionImagePinned', 'demandPlanApproved',
  'demandSnapshotVerified', 'team06TransactionRehearsalPassed', 'productionPreflightPassed',
  'stopTestPassed', 'duplicateRunTestPassed', 'pcProductionDeliveryDisabled',
  'schedulerConfigurationVerified', 'productionActivationApproved',
] as const;
const SCORE_REQUIREMENTS = [
  'scoreRulesApproved', 'scoreConfigVerified', 'finalDeliveryCompleted',
  'fixedLedgersVerified', 'scoreBlockingIssuesResolved',
] as const;

type Requirement = typeof MERGE_REQUIREMENTS[number] | typeof LOAD_REQUIREMENTS[number] | typeof SCORE_REQUIREMENTS[number];

export function evaluateReadiness(evidence: Partial<Record<Requirement, boolean>>) {
  const evaluate = (requirements: readonly Requirement[]) => {
    const missing = requirements.filter((key) => evidence[key] !== true);
    return { ready: missing.length === 0, missing };
  };
  return {
    merge: evaluate(MERGE_REQUIREMENTS),
    productionLoad: evaluate(LOAD_REQUIREMENTS),
    scoreConfirmation: evaluate(SCORE_REQUIREMENTS),
  };
}
