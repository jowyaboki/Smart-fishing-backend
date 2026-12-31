import { TaxonomyRepository } from '../../data/taxonomyRepository';
import {
  EditorialFishingProfileInput,
  ListTaxonomyCandidatesFilters,
  TAXONOMY_ALLOWED_TRANSITIONS,
  TaxonomyCandidate,
  TaxonomyCandidateDetail,
  TaxonomyCandidateStatus,
  TaxonomyDuplicateReasonCode,
  TaxonomyRejectReasonCode,
  TaxonomyReopenReasonCode,
  TaxonomyReviewEvent,
  TaxonomyWithdrawReasonCode,
} from '../../domain/taxonomyModels';
import type { FishSpecies } from '../../domain/models';
import { IdempotencyTransactionMode, runIdempotent } from '../idempotencyService';
import { nowUtcIso } from '../../utils/temporal';

export class ReviewNotFoundError extends Error {
  public readonly statusCode = 404;

  constructor(message: string) {
    super(message);
    this.name = 'ReviewNotFoundError';
  }
}

export class ReviewValidationError extends Error {
  public readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'ReviewValidationError';
  }
}

export class ReviewConflictError extends Error {
  public readonly statusCode = 409;

  constructor(message: string) {
    super(message);
    this.name = 'ReviewConflictError';
  }
}

export interface ReviewActor {
  userId: string;
  role: string;
  requestId?: string | null;
}

export interface ReviewCommandOutcome<T> {
  status: number;
  body: T | { error: string };
}

export interface ApproveCandidateInput {
  candidateId: string;
  expectedVersion: number;
  note?: string;
  conflictResolutionNote?: string;
  editorialDraft?: Record<string, unknown>;
  actor: ReviewActor;
  idempotencyKey?: string;
}

export interface RejectCandidateInput {
  candidateId: string;
  expectedVersion: number;
  reasonCode: TaxonomyRejectReasonCode;
  note: string;
  actor: ReviewActor;
  idempotencyKey?: string;
}

export interface MarkDuplicateCandidateInput {
  candidateId: string;
  expectedVersion: number;
  duplicateOfCandidateId?: string;
  duplicateOfSpeciesId?: string;
  reasonCode?: TaxonomyDuplicateReasonCode;
  note: string;
  actor: ReviewActor;
  idempotencyKey?: string;
}

export interface PublishCandidateInput {
  candidateId: string;
  expectedVersion: number;
  speciesId: string;
  fishingProfile: EditorialFishingProfileInput;
  editorialConfirmation: boolean;
  note?: string;
  actor: ReviewActor;
  idempotencyKey?: string;
}

export interface WithdrawCandidateInput {
  candidateId: string;
  expectedVersion: number;
  reasonCode: TaxonomyWithdrawReasonCode;
  note: string;
  actor: ReviewActor;
  idempotencyKey?: string;
}

export interface ReopenCandidateInput {
  candidateId: string;
  expectedVersion: number;
  reasonCode?: TaxonomyReopenReasonCode;
  note: string;
  actor: ReviewActor;
  idempotencyKey?: string;
}

function isSqliteUniqueConflict(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    return true;
  }
  const message = (err as { message?: unknown }).message;
  return (
    typeof message === 'string' &&
    (message.includes('UNIQUE constraint failed') ||
      message.includes('PRIMARY KEY constraint failed'))
  );
}

function mapRepositoryConflict(err: unknown, contextMessage: string): never {
  if (
    err instanceof ReviewNotFoundError ||
    err instanceof ReviewValidationError ||
    err instanceof ReviewConflictError
  ) {
    throw err;
  }
  if (isSqliteUniqueConflict(err)) {
    throw new ReviewConflictError(contextMessage);
  }
  if (err instanceof Error && err.message === 'CONCURRENT_PUBLISH_CONFLICT') {
    throw new ReviewConflictError('Candidate state or version changed concurrently');
  }
  throw err;
}

export class TaxonomyReviewService {
  private readonly repository: TaxonomyRepository;

  constructor(options?: { repository?: TaxonomyRepository }) {
    this.repository = options?.repository ?? new TaxonomyRepository();
  }

  public listCandidates(filters: ListTaxonomyCandidatesFilters = {}): {
    total: number;
    limit: number;
    offset: number;
    count: number;
    candidates: TaxonomyCandidate[];
  } {
    const limit = Math.max(1, Math.min(100, Math.floor(filters.limit ?? 25)));
    const offset = Math.max(0, Math.floor(filters.offset ?? 0));
    const result = this.repository.listCandidates({ ...filters, limit, offset });
    return {
      total: result.total,
      limit,
      offset,
      count: result.candidates.length,
      candidates: result.candidates,
    };
  }

  public getCandidateDetail(candidateId: string): TaxonomyCandidateDetail {
    const candidate = this.repository.getCandidateById(candidateId);
    if (!candidate) {
      throw new ReviewNotFoundError('Taxonomy candidate not found');
    }

    const names = this.repository.listCandidateNames(candidateId);
    const sourceRecords = this.repository.listSourceRecordsByCandidate(candidateId);
    const reviewEvents = this.repository.listReviewEventsByCandidate(candidateId);

    return {
      candidate,
      names,
      sourceRecords,
      reviewEvents,
      version: candidate.rowVersion,
    };
  }

  private assertTransitionAllowed(
    candidate: TaxonomyCandidate,
    targetStatus: TaxonomyCandidateStatus,
    expectedVersion: number
  ): void {
    const allowedTargets = TAXONOMY_ALLOWED_TRANSITIONS[candidate.status];
    if (!allowedTargets.includes(targetStatus)) {
      throw new ReviewConflictError(
        `Transition from ${candidate.status} to ${targetStatus} is not allowed`
      );
    }
    if (candidate.rowVersion !== expectedVersion) {
      throw new ReviewConflictError(
        `Version conflict: expected ${expectedVersion}, current version is ${candidate.rowVersion}`
      );
    }
  }

  private executeWithIdempotency<T>(
    actor: ReviewActor,
    operation: string,
    idempotencyKey: string | undefined,
    payload: unknown,
    responseStatus: number,
    execute: () => T,
    options?: { transactionMode?: IdempotencyTransactionMode }
  ): ReviewCommandOutcome<T> {
    if (!idempotencyKey) {
      const body =
        options?.transactionMode === 'immediate'
          ? this.repository.runInImmediateTransaction(execute)
          : execute();
      return { status: responseStatus, body };
    }

    const result = runIdempotent(actor.userId, operation, idempotencyKey, payload, execute, {
      responseStatus,
      transactionMode: options?.transactionMode,
    });
    if (!result) {
      return { status: responseStatus, body: execute() };
    }
    return {
      status: result.status,
      body: result.body as T | { error: string },
    };
  }

  public approve(
    input: ApproveCandidateInput
  ): ReviewCommandOutcome<{ candidate: TaxonomyCandidate; event: TaxonomyReviewEvent }> {
    const idempotencyPayload = {
      candidateId: input.candidateId,
      expectedVersion: input.expectedVersion,
      note: input.note ?? null,
      conflictResolutionNote: input.conflictResolutionNote ?? null,
      editorialDraft: input.editorialDraft ?? null,
    };

    return this.executeWithIdempotency(
      input.actor,
      'encyclopedia.candidate.approve',
      input.idempotencyKey,
      idempotencyPayload,
      200,
      () => {
        const candidate = this.repository.getCandidateById(input.candidateId);
        if (!candidate) {
          throw new ReviewNotFoundError('Taxonomy candidate not found');
        }

        this.assertTransitionAllowed(candidate, 'APPROVED', input.expectedVersion);

        const trimmedConflictNote = input.conflictResolutionNote?.trim();
        if (candidate.hasProviderConflict) {
          if (!trimmedConflictNote) {
            throw new ReviewConflictError(
              'A conflictResolutionNote (minimum 15 characters) is required to approve a candidate with provider conflicts'
            );
          }
          if (trimmedConflictNote.length < 15) {
            throw new ReviewValidationError(
              'conflictResolutionNote must be at least 15 characters'
            );
          }
        } else if (trimmedConflictNote !== undefined && trimmedConflictNote.length < 15) {
          throw new ReviewValidationError(
            'conflictResolutionNote must be at least 15 characters'
          );
        }

        const mergedDraft =
          input.editorialDraft !== undefined
            ? { ...(candidate.editorialDraft ?? {}), ...input.editorialDraft }
            : undefined;
        const effectiveNote = input.note?.trim() || trimmedConflictNote || null;

        try {
          const transition = this.repository.transitionCandidateStatusAtomic({
            candidateId: candidate.id,
            fromStatus: candidate.status,
            toStatus: 'APPROVED',
            expectedVersion: input.expectedVersion,
            eventType: 'APPROVED',
            actorUserId: input.actor.userId,
            actorRoleSnapshot: input.actor.role,
            reasonCode: candidate.hasProviderConflict
              ? 'CONFLICT_RESOLVED_AND_APPROVED'
              : 'APPROVED_FOR_PUBLICATION',
            note: effectiveNote,
            editorialDraft: mergedDraft,
            requestId: input.actor.requestId ?? null,
            metadata: {
              ...(trimmedConflictNote ? { conflictResolutionNote: trimmedConflictNote } : {}),
              hadProviderConflict: candidate.hasProviderConflict,
              ...(input.editorialDraft !== undefined ? { editorialDraftUpdated: true } : {}),
            },
          });

          if (!transition) {
            throw new ReviewConflictError('Candidate state or version changed concurrently');
          }
          return transition;
        } catch (err) {
          mapRepositoryConflict(err, 'Candidate conflicts with an existing active taxonomy entry');
        }
      }
    );
  }

  public reject(
    input: RejectCandidateInput
  ): ReviewCommandOutcome<{ candidate: TaxonomyCandidate; event: TaxonomyReviewEvent }> {
    const idempotencyPayload = {
      candidateId: input.candidateId,
      expectedVersion: input.expectedVersion,
      reasonCode: input.reasonCode,
      note: input.note,
    };

    return this.executeWithIdempotency(
      input.actor,
      'encyclopedia.candidate.reject',
      input.idempotencyKey,
      idempotencyPayload,
      200,
      () => {
        const candidate = this.repository.getCandidateById(input.candidateId);
        if (!candidate) {
          throw new ReviewNotFoundError('Taxonomy candidate not found');
        }

        this.assertTransitionAllowed(candidate, 'REJECTED', input.expectedVersion);

        const note = input.note.trim();
        if (note.length < 5) {
          throw new ReviewValidationError('note must be at least 5 characters');
        }

        try {
          const transition = this.repository.transitionCandidateStatusAtomic({
            candidateId: candidate.id,
            fromStatus: candidate.status,
            toStatus: 'REJECTED',
            expectedVersion: input.expectedVersion,
            eventType: 'REJECTED',
            actorUserId: input.actor.userId,
            actorRoleSnapshot: input.actor.role,
            reasonCode: input.reasonCode,
            note,
            requestId: input.actor.requestId ?? null,
          });

          if (!transition) {
            throw new ReviewConflictError('Candidate state or version changed concurrently');
          }
          return transition;
        } catch (err) {
          mapRepositoryConflict(err, 'Candidate transition conflict');
        }
      }
    );
  }

  public markDuplicate(
    input: MarkDuplicateCandidateInput
  ): ReviewCommandOutcome<{ candidate: TaxonomyCandidate; event: TaxonomyReviewEvent }> {
    const idempotencyPayload = {
      candidateId: input.candidateId,
      expectedVersion: input.expectedVersion,
      duplicateOfCandidateId: input.duplicateOfCandidateId ?? null,
      duplicateOfSpeciesId: input.duplicateOfSpeciesId ?? null,
      reasonCode: input.reasonCode ?? null,
      note: input.note,
    };

    return this.executeWithIdempotency(
      input.actor,
      'encyclopedia.candidate.duplicate',
      input.idempotencyKey,
      idempotencyPayload,
      200,
      () => {
        const hasCandidateTarget = Boolean(input.duplicateOfCandidateId);
        const hasSpeciesTarget = Boolean(input.duplicateOfSpeciesId);
        if (hasCandidateTarget === hasSpeciesTarget) {
          throw new ReviewValidationError(
            'Provide exactly one of duplicateOfCandidateId or duplicateOfSpeciesId'
          );
        }

        if (input.duplicateOfCandidateId && input.duplicateOfCandidateId === input.candidateId) {
          throw new ReviewValidationError('A candidate cannot be marked as a duplicate of itself');
        }

        const note = input.note.trim();
        if (note.length < 5) {
          throw new ReviewValidationError('note must be at least 5 characters');
        }

        const candidate = this.repository.getCandidateById(input.candidateId);
        if (!candidate) {
          throw new ReviewNotFoundError('Taxonomy candidate not found');
        }

        this.assertTransitionAllowed(candidate, 'DUPLICATE', input.expectedVersion);

        if (input.duplicateOfCandidateId) {
          const targetCandidate = this.repository.getCandidateById(input.duplicateOfCandidateId);
          if (!targetCandidate) {
            throw new ReviewNotFoundError('Target duplicate candidate not found');
          }
        } else if (input.duplicateOfSpeciesId) {
          if (!this.repository.speciesExistsById(input.duplicateOfSpeciesId)) {
            throw new ReviewNotFoundError('Target duplicate species not found');
          }
        }

        const reasonCode =
          input.reasonCode ??
          (input.duplicateOfCandidateId ? 'DUPLICATE_CANDIDATE' : 'EXISTING_SPECIES');

        try {
          const transition = this.repository.transitionCandidateStatusAtomic({
            candidateId: candidate.id,
            fromStatus: candidate.status,
            toStatus: 'DUPLICATE',
            expectedVersion: input.expectedVersion,
            eventType: 'MARKED_DUPLICATE',
            actorUserId: input.actor.userId,
            actorRoleSnapshot: input.actor.role,
            reasonCode,
            note,
            duplicateOfCandidateId: input.duplicateOfCandidateId ?? null,
            duplicateOfSpeciesId: input.duplicateOfSpeciesId ?? null,
            requestId: input.actor.requestId ?? null,
            metadata: {
              duplicateTargetKind: input.duplicateOfCandidateId ? 'candidate' : 'species',
            },
          });

          if (!transition) {
            throw new ReviewConflictError('Candidate state or version changed concurrently');
          }
          return transition;
        } catch (err) {
          mapRepositoryConflict(err, 'Candidate duplicate transition conflict');
        }
      }
    );
  }

  public publish(input: PublishCandidateInput): ReviewCommandOutcome<{
    species: FishSpecies;
    candidate: TaxonomyCandidate;
    event: TaxonomyReviewEvent;
  }> {
    const idempotencyPayload = {
      candidateId: input.candidateId,
      expectedVersion: input.expectedVersion,
      speciesId: input.speciesId,
      fishingProfile: input.fishingProfile,
      editorialConfirmation: input.editorialConfirmation,
      note: input.note ?? null,
    };

    return this.executeWithIdempotency(
      input.actor,
      'encyclopedia.candidate.publish',
      input.idempotencyKey,
      idempotencyPayload,
      201,
      () => {
        if (input.editorialConfirmation !== true) {
          throw new ReviewValidationError('editorialConfirmation must be true to publish');
        }

        const profile = input.fishingProfile;
        if (profile.optimalWaterTempMin > profile.optimalWaterTempMax) {
          throw new ReviewValidationError(
            'optimalWaterTempMin must be less than or equal to optimalWaterTempMax'
          );
        }
        if (
          profile.minLegalSizeCm !== undefined &&
          (!profile.minLegalSizeReference || profile.minLegalSizeReference.trim().length < 3)
        ) {
          throw new ReviewValidationError(
            'minLegalSizeReference is required when minLegalSizeCm is provided'
          );
        }

        const candidate = this.repository.getCandidateById(input.candidateId);
        if (!candidate) {
          throw new ReviewNotFoundError('Taxonomy candidate not found');
        }

        this.assertTransitionAllowed(candidate, 'PUBLISHED', input.expectedVersion);

        try {
          const outcome = this.repository.publishCandidateAtomically({
            candidateId: candidate.id,
            expectedVersion: input.expectedVersion,
            speciesId: input.speciesId,
            fishingProfile: {
              ...profile,
              commonName: profile.commonName.trim(),
              moroccanName: profile.moroccanName?.trim(),
              preferredBait: profile.preferredBait.map((b) => b.trim()),
              description: profile.description.trim(),
              minLegalSizeReference: profile.minLegalSizeReference?.trim(),
            },
            actorUserId: input.actor.userId,
            actorRoleSnapshot: input.actor.role,
            note: input.note?.trim() || null,
            requestId: input.actor.requestId ?? null,
          });

          if (outcome.outcome === 'CONFLICT') {
            if (outcome.reason === 'ALREADY_PUBLISHED') {
              throw new ReviewConflictError(
                'Candidate has already been published and cannot be published again'
              );
            }
            if (outcome.reason === 'SPECIES_ID_EXISTS') {
              throw new ReviewConflictError(
                `A public species with id '${input.speciesId}' already exists`
              );
            }
            throw new ReviewConflictError('Candidate state or version changed concurrently');
          }

          return {
            species: outcome.species,
            candidate: outcome.candidate,
            event: outcome.event,
          };
        } catch (err) {
          mapRepositoryConflict(
            err,
            'Publication conflict with an existing species or active published candidate'
          );
        }
      },
      { transactionMode: 'immediate' }
    );
  }

  public withdraw(
    input: WithdrawCandidateInput
  ): ReviewCommandOutcome<{ candidate: TaxonomyCandidate; event: TaxonomyReviewEvent }> {
    const idempotencyPayload = {
      candidateId: input.candidateId,
      expectedVersion: input.expectedVersion,
      reasonCode: input.reasonCode,
      note: input.note,
    };

    return this.executeWithIdempotency(
      input.actor,
      'encyclopedia.candidate.withdraw',
      input.idempotencyKey,
      idempotencyPayload,
      200,
      () => {
        const note = input.note.trim();
        if (note.length < 10) {
          throw new ReviewValidationError('note must be at least 10 characters');
        }

        const candidate = this.repository.getCandidateById(input.candidateId);
        if (!candidate) {
          throw new ReviewNotFoundError('Taxonomy candidate not found');
        }

        this.assertTransitionAllowed(candidate, 'WITHDRAWN', input.expectedVersion);

        const withdrawnAtUtc = nowUtcIso();

        try {
          const transition = this.repository.transitionCandidateStatusAtomic({
            candidateId: candidate.id,
            fromStatus: candidate.status,
            toStatus: 'WITHDRAWN',
            expectedVersion: input.expectedVersion,
            eventType: 'WITHDRAWN',
            actorUserId: input.actor.userId,
            actorRoleSnapshot: input.actor.role,
            reasonCode: input.reasonCode,
            note,
            withdrawnAtUtc,
            decidedAtUtc: withdrawnAtUtc,
            requestId: input.actor.requestId ?? null,
            metadata: {
              curationOnlyWithdrawal: true,
              publicSpeciesPreserved: true,
            },
          });

          if (!transition) {
            throw new ReviewConflictError('Candidate state or version changed concurrently');
          }
          return transition;
        } catch (err) {
          mapRepositoryConflict(err, 'Candidate withdrawal conflict');
        }
      }
    );
  }

  public reopen(
    input: ReopenCandidateInput
  ): ReviewCommandOutcome<{ candidate: TaxonomyCandidate; event: TaxonomyReviewEvent }> {
    const reasonCode = input.reasonCode ?? 'REEXAMINATION';
    const idempotencyPayload = {
      candidateId: input.candidateId,
      expectedVersion: input.expectedVersion,
      reasonCode,
      note: input.note,
    };

    return this.executeWithIdempotency(
      input.actor,
      'encyclopedia.candidate.reopen',
      input.idempotencyKey,
      idempotencyPayload,
      200,
      () => {
        const note = input.note.trim();
        if (note.length < 5) {
          throw new ReviewValidationError('note must be at least 5 characters');
        }

        const candidate = this.repository.getCandidateById(input.candidateId);
        if (!candidate) {
          throw new ReviewNotFoundError('Taxonomy candidate not found');
        }

        this.assertTransitionAllowed(candidate, 'PENDING_REVIEW', input.expectedVersion);

        const previousStatus = candidate.status;

        try {
          const transition = this.repository.transitionCandidateStatusAtomic({
            candidateId: candidate.id,
            fromStatus: previousStatus,
            toStatus: 'PENDING_REVIEW',
            expectedVersion: input.expectedVersion,
            eventType: 'REOPENED_FOR_REVIEW',
            actorUserId: input.actor.userId,
            actorRoleSnapshot: input.actor.role,
            reasonCode,
            note,
            clearDuplicateTargets: previousStatus === 'DUPLICATE',
            requestId: input.actor.requestId ?? null,
            metadata: {
              previousStatus,
              ...(candidate.publishedSpeciesId
                ? { preservedPublishedSpeciesId: candidate.publishedSpeciesId }
                : {}),
              ...(previousStatus === 'DUPLICATE'
                ? {
                    clearedDuplicateTargetId:
                      candidate.duplicateOfCandidateId ?? candidate.duplicateOfSpeciesId,
                  }
                : {}),
            },
          });

          if (!transition) {
            throw new ReviewConflictError('Candidate state or version changed concurrently');
          }
          return transition;
        } catch (err) {
          mapRepositoryConflict(
            err,
            'Cannot reopen candidate because another active candidate already references this external taxonomic identifier'
          );
        }
      }
    );
  }
}
