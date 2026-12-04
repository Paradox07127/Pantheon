import { deliveryInboxHandlers } from './delivery-inbox.js';
import { runtimeReviewHandlers } from './runtime-review.js';
import { memoryHandlers, memoryPreparers } from './memory.js';
import { projectIntroPreparers } from './project-intro.js';
import { baselinePreparers } from './baseline.js';
import { environmentCheckHandlers } from './environment-check.js';
import { branchLandingHandlers, branchLandingPreparers } from './branch-landing.js';
import { conductorPreparers } from './conductor.js';
import { changeStoryHandlers } from './change-story.js';
import type { Handlers, Preparers } from './context.js';
import { setProjectResident } from './resident.js';
import { botHandlers, botPreparers } from './bot-commands.js';
import './bot-rotation.js';
import { channelHandlers } from './channel.js';
import { resolveSignal } from './signals.js';
import { routineHandlers } from './routines.js';
import { projectFactHandlers } from './project-facts.js';
import { projectHandlers, projectPreparers } from './project.js';
import { prepareResolve, sessionHandlers } from './session.js';
import { workbenchSessionHandlers } from './workbench-session.js';
import { approvalHandlers } from './approvals.js';
import { prepareRangeReview, prepareReviewRequest, reviewHandlers } from './review.js';
import { settingProposalPreparers } from './setting-proposal.js';
import { deliveryDispatchHandlers, deliveryDispatchPreparers } from './delivery-dispatch.js';
import { deliveryHandlers, deliveryPreparers } from './delivery.js';
import { deliveryContractHandlers } from './delivery-contract.js';
import { deliveryHandoffHandlers, deliveryHandoffPreparers } from './delivery-handoff.js';
import { deliveryCoordinatorHandlers } from './delivery-coordinator.js';
import { deliveryWatchHandlers, deliveryWatchPreparers } from './delivery-watch.js';
import { deliveryAttentionHandlers } from './delivery-attention.js';
import { projectPlanPreparers } from './project-plan.js';
import { workflowPolicyHandlers } from './workflow-policy.js';
import { inPlaceSessionHandlers } from './in-place-session.js';
import { visualHandlers } from './visual.js';
import { appSettingsHandlers } from './app-settings.js';
import { deviceHandlers } from './devices.js';
import { projectBriefHandlers } from './project-brief.js';
import { briefProseHandlers } from './project-brief-prose.js';
import { personalKeyHandlers } from './personal-keys.js';

import { reviewExperimentHandlers } from './review-experiment.js';
import { reviewStrategyEvidenceHandlers } from './review-strategy-evidence.js';
import { reviewStrategyAdoptionHandlers } from './review-strategy-adoption.js';

export const handlers: Handlers = {
  ...deliveryHandlers,
  ...deliveryContractHandlers,
  ...deliveryHandoffHandlers,
  ...deliveryCoordinatorHandlers,
  ...deliveryInboxHandlers,
  ...deliveryWatchHandlers,
  ...deliveryAttentionHandlers,
  ...reviewExperimentHandlers,
  ...reviewStrategyEvidenceHandlers,
  ...reviewStrategyAdoptionHandlers,
  ...memoryHandlers,
  ...projectHandlers,
  'project.resident.set': setProjectResident,
  ...botHandlers,
  ...channelHandlers,
  ...routineHandlers,
  ...deliveryDispatchHandlers,
  'project.signal.resolve': resolveSignal,
  ...projectFactHandlers,
  ...environmentCheckHandlers,
  ...branchLandingHandlers,
  ...changeStoryHandlers,
  ...sessionHandlers,
  ...runtimeReviewHandlers,
  ...workbenchSessionHandlers,
  ...approvalHandlers,
  ...reviewHandlers,
  ...workflowPolicyHandlers,
  ...inPlaceSessionHandlers,
  ...appSettingsHandlers,
  ...deviceHandlers,
  ...projectBriefHandlers,
  ...briefProseHandlers,
  ...personalKeyHandlers,
  ...visualHandlers,
};

export const preparers: Preparers = {
  ...memoryPreparers,
  ...projectPreparers,
  ...baselinePreparers,
  ...projectIntroPreparers,
  ...branchLandingPreparers,
  ...conductorPreparers,
  ...botPreparers,
  ...settingProposalPreparers,
  ...deliveryPreparers,
  ...deliveryDispatchPreparers,
  ...deliveryHandoffPreparers,
  ...deliveryWatchPreparers,
  ...projectPlanPreparers,
  'review.request': prepareReviewRequest,
  'review.range': prepareRangeReview,
  'session.resolve': prepareResolve,
};
