import type { TUI } from '@earendil-works/pi-tui';
import type { ChatOperationSnapshot, DurableChatApproval, DurableChatQuestion } from '@siftkit/contracts';

import { getErrorMessage } from '../../lib/errors.ts';
import { ApprovalOverlay, DISMISSED, QuestionOverlay } from './overlays.ts';
import type { SessionClient } from './session-client.ts';
import type { TranscriptView } from './transcript-view.ts';

/** A run's approval and question overlays: each pending one opens once and its answer is posted. */
export class PromptOverlays {
  private readonly tui: TUI;
  private readonly client: SessionClient;
  private readonly transcript: TranscriptView;
  /** Approval and question ids already shown, so a later snapshot of the same pending one does not reopen it. */
  private readonly prompted = new Set<string>();
  /** Overlays still awaiting the user, by approval or question id. */
  private readonly overlays = new Map<string, ApprovalOverlay | QuestionOverlay>();

  constructor(tui: TUI, client: SessionClient, transcript: TranscriptView) {
    this.tui = tui;
    this.client = client;
    this.transcript = transcript;
  }

  /** Approvals never auto-approve: each pending actionable one waits on the user's overlay choice. */
  open({ approval, question }: ChatOperationSnapshot, sessionId: string): void {
    const pendingApproval = approval?.actionable && approval.outcome === null ? approval : null;
    const pendingQuestion = question?.actionable && question.outcome === null ? question : null;
    for (const id of this.overlays.keys()) {
      if (id !== pendingApproval?.approvalId && id !== pendingQuestion?.questionId) this.dismiss(id);
    }
    if (pendingApproval !== null && !this.prompted.has(pendingApproval.approvalId)) void this.answerApproval(pendingApproval, sessionId);
    if (pendingQuestion !== null && !this.prompted.has(pendingQuestion.questionId)) void this.answerQuestion(pendingQuestion, sessionId);
  }

  /** Forgets the id too, so a later snapshot still pending on it reopens the overlay. */
  dismiss(id: string): void {
    this.overlays.get(id)?.dismiss();
    this.overlays.delete(id);
    this.prompted.delete(id);
  }

  dismissAll(): void {
    for (const id of this.overlays.keys()) this.dismiss(id);
  }

  private async answerApproval(approval: DurableChatApproval, sessionId: string): Promise<void> {
    const overlay = new ApprovalOverlay(this.tui, approval);
    this.prompted.add(approval.approvalId);
    this.overlays.set(approval.approvalId, overlay);
    const decision = await overlay.result();
    if (decision === DISMISSED) return;
    this.overlays.delete(approval.approvalId);
    try {
      await this.client.decide(sessionId, decision);
    } catch (error) {
      this.failed(approval.approvalId, getErrorMessage(error));
    }
  }

  /** Esc aborts the question by stopping the run, which records it as aborted. */
  private async answerQuestion(question: DurableChatQuestion, sessionId: string): Promise<void> {
    const overlay = new QuestionOverlay(this.tui, question);
    this.prompted.add(question.questionId);
    this.overlays.set(question.questionId, overlay);
    const reply = await overlay.result();
    if (reply === DISMISSED) return;
    this.overlays.delete(question.questionId);
    try {
      if (reply === null) await this.client.stopActive(sessionId);
      else await this.client.answerQuestion(sessionId, { questionId: question.questionId, reply });
    } catch (error) {
      this.failed(question.questionId, getErrorMessage(error));
    }
  }

  /** A failed post forgets the id, so the next snapshot of the still-pending prompt reopens it. */
  private failed(id: string, message: string): void {
    this.prompted.delete(id);
    this.transcript.addNotice('error', message);
    this.tui.requestRender();
  }
}
