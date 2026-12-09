import type {
  ApprovalDecision,
  ApprovalRequestInput,
  ApprovalRequester,
  LiveApprovalMode,
} from './approval-gate.ts';

/**
 * Reads the live mode on every tool call so a run can switch between
 * off / interactive / auto while it is executing.
 */
export class ModeSwitchedApprovalRequester implements ApprovalRequester {
  private readonly liveMode: LiveApprovalMode;
  private readonly humanGate: ApprovalRequester;
  private readonly llmGate: ApprovalRequester;

  constructor(
    liveMode: LiveApprovalMode,
    humanGate: ApprovalRequester,
    llmGate: ApprovalRequester,
  ) {
    this.liveMode = liveMode;
    this.humanGate = humanGate;
    this.llmGate = llmGate;
  }

  request(input: ApprovalRequestInput): Promise<ApprovalDecision> {
    // `escalate: true` is the agent naming a person, so `off` and `auto` never answer for them; the call
    // parks on the human gate even where the run otherwise approves or auto-reviews everything.
    if (input.manualReview) return this.humanGate.request(input);
    switch (this.liveMode.mode) {
      case 'off':
        return Promise.resolve({ kind: 'approve' });
      case 'interactive':
        return this.humanGate.request(input);
      case 'auto':
        return this.llmGate.request(input);
    }
  }
}
