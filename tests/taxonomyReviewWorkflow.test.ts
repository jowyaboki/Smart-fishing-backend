import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import express from 'express';
import { createApp } from '../src/app';
import { closeDatabase, getDatabase, setDatabaseForTesting } from '../src/data/database';
import { TaxonomyRepository } from '../src/data/taxonomyRepository';
import {
  ReviewConflictError,
  TaxonomyReviewService,
} from '../src/services/encyclopedia/taxonomyReviewService';
import { metricsService } from '../src/services/observability/metricsService';

const TS = '2026-12-31T10:00:00.000Z';

const VALID_PROFILE = {
  commonName: 'Sar commun test',
  moroccanName: 'Sargo test',
  category: 'rock' as const,
  preferredBait: ['Calmar', 'Crevette'],
  optimalTide: 'Rising' as const,
  optimalWaterTempMin: 16,
  optimalWaterTempMax: 22,
  optimalWindMaxKmh: 20,
  description: 'Espèce côtière fréquentant les zones rocheuses de l’Atlantique marocain.',
  minLegalSizeCm: 23,
  minLegalSizeReference: 'Arrêté ministériel réf. TEST-2026-01',
};

async function createUserAndToken(
  app: express.Express,
  db: DatabaseType,
  email: string,
  role: 'USER' | 'ADMIN'
): Promise<{ userId: string; token: string }> {
  const password = 'StrongReviewPass!123';
  const reg = await request(app).post('/api/v1/auth/register').send({
    email,
    password,
    name: role === 'ADMIN' ? 'Curator Admin' : 'Angler User',
  });
  expect(reg.status).toBe(201);
  const userId = reg.body.user.id as string;
  if (role === 'ADMIN') {
    db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(userId);
  }
  const login = await request(app).post('/api/v1/auth/login').send({ email, password });
  expect(login.status).toBe(200);
  return { userId, token: login.body.token as string };
}

function seedPendingCandidate(
  repo: TaxonomyRepository,
  overrides: {
    scientificName?: string;
    externalId?: string;
    hasProviderConflict?: boolean;
    conflictFlags?: string[];
  } = {}
) {
  const scientificName = overrides.scientificName ?? 'Diplodus sargus test';
  const externalId =
    overrides.externalId ?? `${Math.floor(100000 + Math.random() * 899999)}`;
  return repo.createCandidateWithAudit({
    candidate: {
      canonicalScientificName: scientificName,
      scientificNameKey: scientificName.toLowerCase(),
      scientificAuthority: '(Linnaeus, 1758)',
      taxonomicRank: 'Species',
      taxonomicStatus: 'ACCEPTED',
      primarySourceId: 'worms',
      primaryExternalId: externalId,
      classification: { kingdom: 'Animalia', family: 'Sparidae', genus: 'Diplodus' },
      environmentFlags: { isMarine: true, isFreshwater: false },
      matchScore: 88,
      matchBreakdown: { finalScore: 88 },
      hasProviderConflict: overrides.hasProviderConflict ?? false,
      conflictFlags: overrides.conflictFlags ?? [],
      createdAtUtc: TS,
      updatedAtUtc: TS,
    },
    names: [
      {
        nameType: 'SCIENTIFIC_ACCEPTED',
        languageTag: 'la-x-taxon',
        script: 'LATN',
        rawName: scientificName,
        normalizedName: scientificName.toLowerCase(),
        searchKey: scientificName.toLowerCase(),
        isPreferred: true,
        provenanceOrigin: 'EXTERNAL_SOURCE',
      },
    ],
    actorType: 'SYSTEM_INGEST',
    note: 'Seeded candidate for ENC-04 workflow test',
  }).candidate;
}

describe('ENC-04 Taxonomy Review Workflow, Concurrency, Idempotency & Audit', () => {
  let db: DatabaseType;
  let app: express.Express;
  let repo: TaxonomyRepository;
  let adminToken: string;
  let adminUserId: string;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    setDatabaseForTesting(db);
    metricsService.reset();
    repo = new TaxonomyRepository(db);
    app = createApp();
    const admin = await createUserAndToken(app, db, 'curator@example.com', 'ADMIN');
    adminToken = admin.token;
    adminUserId = admin.userId;
  });

  afterEach(() => {
    closeDatabase();
    metricsService.reset();
  });

  describe('1. Matrice complète des transitions autorisées (11 transitions)', () => {
    it('PENDING_REVIEW -> APPROVED -> PUBLISHED -> WITHDRAWN -> PENDING_REVIEW', async () => {
      const c = seedPendingCandidate(repo, { scientificName: 'Pagellus erythrinus' });

      // PENDING_REVIEW -> APPROVED (must NOT create fish_species yet)
      const approveRes = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 1,
          note: 'Taxonomie validée via WoRMS.',
          editorialDraft: { commonName: 'Pageot commun' },
        });
      expect(approveRes.status).toBe(200);
      expect(approveRes.body.candidate.status).toBe('APPROVED');
      expect(approveRes.body.candidate.rowVersion).toBe(2);
      expect(approveRes.body.candidate.editorialDraft).toEqual({ commonName: 'Pageot commun' });
      expect(repo.speciesExistsById('pagellus-erythrinus')).toBe(false);

      // APPROVED -> PUBLISHED (must use strictly canonicalScientificName)
      const publishRes = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 2,
          speciesId: 'pagellus-erythrinus',
          fishingProfile: VALID_PROFILE,
          editorialConfirmation: true,
          note: 'Publication éditoriale validée.',
        });
      expect(publishRes.status).toBe(201);
      expect(publishRes.body.species.id).toBe('pagellus-erythrinus');
      expect(publishRes.body.species.scientificName).toBe('Pagellus erythrinus');
      expect(publishRes.body.species.minLegalSizeCm).toBe(23);
      expect(publishRes.body.candidate.status).toBe('PUBLISHED');
      expect(publishRes.body.candidate.publishedSpeciesId).toBe('pagellus-erythrinus');
      expect(publishRes.body.candidate.rowVersion).toBe(3);
      expect(publishRes.body.event.metadata).toMatchObject({
        editorialConfirmation: true,
        minLegalSizeReference: VALID_PROFILE.minLegalSizeReference,
      });

      // Attach a user journal catch record linked by speciesName to verify WITHDRAWN preserves it
      const user = await createUserAndToken(app, db, 'angler-catch@example.com', 'USER');
      const sessionRes = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          title: 'Session Pageot',
          spotName: 'Agadir',
          latitude: 30.4,
          longitude: -9.6,
          startTime: '2026-12-30T08:00:00Z',
        });
      expect(sessionRes.status).toBe(201);
      const catchRes = await request(app)
        .post('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          sessionId: sessionRes.body.id,
          speciesName: 'Pagellus erythrinus',
          weightKg: 1.2,
        });
      expect(catchRes.status).toBe(201);

      // PUBLISHED -> WITHDRAWN (curation-only: public species & catch record preserved!)
      const withdrawRes = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/withdraw`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 3,
          reasonCode: 'EDITORIAL_CORRECTION',
          note: 'Correction éditoriale planifiée sur le texte descriptif.',
        });
      expect(withdrawRes.status).toBe(200);
      expect(withdrawRes.body.candidate.status).toBe('WITHDRAWN');
      expect(withdrawRes.body.candidate.withdrawnAtUtc).toBeTruthy();
      expect(withdrawRes.body.candidate.publishedSpeciesId).toBe('pagellus-erythrinus');
      expect(withdrawRes.body.candidate.rowVersion).toBe(4);

      const publicSpecies = await request(app).get('/api/v1/encyclopedia/species/pagellus-erythrinus');
      expect(publicSpecies.status).toBe(200);
      expect(publicSpecies.body.scientificName).toBe('Pagellus erythrinus');

      const catchesAfter = await request(app)
        .get('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${user.token}`);
      expect(catchesAfter.body.catches).toHaveLength(1);

      // WITHDRAWN -> PENDING_REVIEW (reopen preserves historical publishedSpeciesId)
      const reopenRes = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/reopen`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 4,
          reasonCode: 'CORRECTION',
          note: 'Réouverture pour réexamen complet.',
        });
      expect(reopenRes.status).toBe(200);
      expect(reopenRes.body.candidate.status).toBe('PENDING_REVIEW');
      expect(reopenRes.body.candidate.publishedSpeciesId).toBe('pagellus-erythrinus');
      expect(reopenRes.body.candidate.rowVersion).toBe(5);
      expect(reopenRes.body.event.eventType).toBe('REOPENED_FOR_REVIEW');
      expect(reopenRes.body.event.actorUserId).toBe(adminUserId);
      expect(reopenRes.body.event.actorRoleSnapshot).toBe('ADMIN');
    });

    it('PENDING_REVIEW -> REJECTED -> PENDING_REVIEW and APPROVED -> REJECTED', async () => {
      const c1 = seedPendingCandidate(repo);

      const reject1 = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c1.id}/reject`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 1,
          reasonCode: 'NON_MARINE',
          note: 'Espèce strictement d’eau douce.',
        });
      expect(reject1.status).toBe(200);
      expect(reject1.body.candidate.status).toBe('REJECTED');

      const reopen1 = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c1.id}/reopen`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 2,
          note: 'Nouvelle preuve de présence estuarienne.',
        });
      expect(reopen1.status).toBe(200);
      expect(reopen1.body.candidate.status).toBe('PENDING_REVIEW');

      const approve1 = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c1.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 3 });
      expect(approve1.status).toBe(200);

      // APPROVED -> PENDING_REVIEW
      const reopenApproved = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c1.id}/reopen`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 4, note: 'Retour en attente de vérification.' });
      expect(reopenApproved.status).toBe(200);
      expect(reopenApproved.body.candidate.status).toBe('PENDING_REVIEW');

      const approve2 = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c1.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 5 });
      expect(approve2.status).toBe(200);

      // APPROVED -> REJECTED
      const rejectFromApproved = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c1.id}/reject`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 6,
          reasonCode: 'OUT_OF_SCOPE',
          note: 'Hors zone géographique marocaine.',
        });
      expect(rejectFromApproved.status).toBe(200);
      expect(rejectFromApproved.body.candidate.status).toBe('REJECTED');
    });

    it('PENDING_REVIEW/APPROVED -> DUPLICATE -> PENDING_REVIEW (clears candidate target, keeps audit)', async () => {
      const target = seedPendingCandidate(repo, { scientificName: 'Dentex gibbosus' });
      const dup1 = seedPendingCandidate(repo, { scientificName: 'Dentex filosus' });
      const dup2 = seedPendingCandidate(repo, { scientificName: 'Diplodus sp test' });

      // Existing species id from seed
      const existingSpeciesRes = await request(app).get('/api/v1/encyclopedia/species');
      const existingSpeciesId = existingSpeciesRes.body.species[0].id as string;

      // PENDING_REVIEW -> DUPLICATE (target candidate)
      const markDup1 = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${dup1.id}/duplicate`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 1,
          duplicateOfCandidateId: target.id,
          note: 'Synonyme du candidat principal.',
        });
      expect(markDup1.status).toBe(200);
      expect(markDup1.body.candidate.status).toBe('DUPLICATE');
      expect(markDup1.body.candidate.duplicateOfCandidateId).toBe(target.id);
      expect(markDup1.body.candidate.duplicateOfSpeciesId).toBeNull();
      expect(markDup1.body.event.duplicateTargetId).toBe(target.id);

      // DUPLICATE -> PENDING_REVIEW clears target columns but preserves audit history
      const reopenDup = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${dup1.id}/reopen`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 2,
          note: 'Réexamen après mise à jour taxonomique.',
        });
      expect(reopenDup.status).toBe(200);
      expect(reopenDup.body.candidate.duplicateOfCandidateId).toBeNull();
      expect(reopenDup.body.candidate.duplicateOfSpeciesId).toBeNull();
      const events = repo.listReviewEventsByCandidate(dup1.id);
      const dupEvent = events.find((e) => e.eventType === 'MARKED_DUPLICATE');
      expect(dupEvent?.duplicateTargetId).toBe(target.id);

      // APPROVED -> DUPLICATE (target existing species)
      const approve2 = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${dup2.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 1 });
      expect(approve2.status).toBe(200);

      const markDup2 = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${dup2.id}/duplicate`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 2,
          duplicateOfSpeciesId: existingSpeciesId,
          reasonCode: 'EXISTING_SPECIES',
          note: 'Déjà présent dans le catalogue public.',
        });
      expect(markDup2.status).toBe(200);
      expect(markDup2.body.candidate.duplicateOfSpeciesId).toBe(existingSpeciesId);
      expect(markDup2.body.event.duplicateTargetId).toBe(existingSpeciesId);
    });
  });

  describe('2. Transitions interdites (HTTP 409) et validations métier', () => {
    it('rejette toutes les transitions non autorisées avec HTTP 409', async () => {
      const c = seedPendingCandidate(repo);

      // PENDING_REVIEW -> PUBLISHED forbidden
      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
              expectedVersion: 1,
              speciesId: 'forbidden-direct-publish',
              fishingProfile: VALID_PROFILE,
              editorialConfirmation: true,
            })
        ).status
      ).toBe(409);

      // PENDING_REVIEW -> WITHDRAWN forbidden
      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/withdraw`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
              expectedVersion: 1,
              reasonCode: 'TAXONOMIC_ERROR',
              note: 'Tentative de retrait interdite.',
            })
        ).status
      ).toBe(409);

      // PENDING_REVIEW -> PENDING_REVIEW (reopen) forbidden
      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/reopen`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ expectedVersion: 1, note: 'Tentative invalide.' })
        ).status
      ).toBe(409);

      // Reject then verify REJECTED -> APPROVED and REJECTED -> PUBLISHED forbidden
      await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/reject`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 1, reasonCode: 'INVALID_TAXON', note: 'Taxon invalide.' });

      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/approve`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ expectedVersion: 2 })
        ).status
      ).toBe(409);
      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
              expectedVersion: 2,
              speciesId: 'forbidden-after-reject',
              fishingProfile: VALID_PROFILE,
              editorialConfirmation: true,
            })
        ).status
      ).toBe(409);
    });

    it('exige conflictResolutionNote >= 15 caractères si hasProviderConflict est vrai', async () => {
      const conflicted = seedPendingCandidate(repo, {
        hasProviderConflict: true,
        conflictFlags: ['STATUS_DISAGREEMENT'],
      });

      // Missing note -> 409
      const missingRes = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${conflicted.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 1 });
      expect(missingRes.status).toBe(409);

      // Too short -> 400
      const shortRes = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${conflicted.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 1, conflictResolutionNote: 'trop court' });
      expect(shortRes.status).toBe(400);

      // Valid resolution note -> 200
      const okRes = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${conflicted.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 1,
          conflictResolutionNote: 'Conflit WoRMS/FAO arbitré après vérification bibliographique.',
        });
      expect(okRes.status).toBe(200);
      expect(okRes.body.event.reasonCode).toBe('CONFLICT_RESOLVED_AND_APPROVED');
    });

    it('valide XOR, auto-référence et existence des cibles sur /duplicate', async () => {
      const c = seedPendingCandidate(repo);
      const missingCandidateId = 'tc-00000000-0000-4000-8000-000000000099';

      // Neither
      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/duplicate`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ expectedVersion: 1, note: 'Cible manquante.' })
        ).status
      ).toBe(400);

      // Both
      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/duplicate`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
              expectedVersion: 1,
              duplicateOfCandidateId: missingCandidateId,
              duplicateOfSpeciesId: 'valid-slug',
              note: 'Double cible interdite.',
            })
        ).status
      ).toBe(400);

      // Self-reference
      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/duplicate`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
              expectedVersion: 1,
              duplicateOfCandidateId: c.id,
              note: 'Auto-référence interdite.',
            })
        ).status
      ).toBe(400);

      // Nonexistent target candidate -> 404
      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/duplicate`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
              expectedVersion: 1,
              duplicateOfCandidateId: missingCandidateId,
              note: 'Cible absente.',
            })
        ).status
      ).toBe(404);
    });

    it('valide minLegalSizeReference, temp min<=max, editorialConfirmation et collision speciesId sur /publish', async () => {
      const c = seedPendingCandidate(repo, { scientificName: 'Spondyliosoma cantharus' });
      await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 1 });

      // editorialConfirmation false -> 400
      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
              expectedVersion: 2,
              speciesId: 'black-seabream-test',
              fishingProfile: VALID_PROFILE,
              editorialConfirmation: false,
            })
        ).status
      ).toBe(400);

      // minLegalSizeCm without minLegalSizeReference -> 400
      const { minLegalSizeReference: _omitRef, ...noRefProfile } = VALID_PROFILE;
      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
              expectedVersion: 2,
              speciesId: 'black-seabream-test',
              fishingProfile: noRefProfile,
              editorialConfirmation: true,
            })
        ).status
      ).toBe(400);

      // optimalWaterTempMin > optimalWaterTempMax -> 400
      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
              expectedVersion: 2,
              speciesId: 'black-seabream-test',
              fishingProfile: { ...VALID_PROFILE, optimalWaterTempMin: 25, optimalWaterTempMax: 15 },
              editorialConfirmation: true,
            })
        ).status
      ).toBe(400);

      // Unknown field scientificName in body rejected by .strict() -> 400
      expect(
        (
          await request(app)
            .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
              expectedVersion: 2,
              speciesId: 'black-seabream-test',
              scientificName: 'Spoofed Name',
              fishingProfile: VALID_PROFILE,
              editorialConfirmation: true,
            })
        ).status
      ).toBe(400);

      // Optional fields omitted are not serialized as null in response
      const profileWithoutOptionals = {
        commonName: 'Dorade grise test',
        category: 'rock' as const,
        preferredBait: ['Couteau'],
        optimalTide: 'Rising' as const,
        optimalWaterTempMin: 15,
        optimalWaterTempMax: 21,
        optimalWindMaxKmh: 22,
        description: 'Poisson de fond rocheux fréquent sur la côte atlantique.',
      };
      const existingSpecies = (await request(app).get('/api/v1/encyclopedia/species')).body
        .species[0].id as string;

      // Colliding speciesId -> 409
      const collideRes = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 2,
          speciesId: existingSpecies,
          fishingProfile: profileWithoutOptionals,
          editorialConfirmation: true,
        });
      expect(collideRes.status).toBe(409);

      // Valid publish without optionals -> 201 and undefined keys omitted
      const okRes = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 2,
          speciesId: 'black-seabream-test',
          fishingProfile: profileWithoutOptionals,
          editorialConfirmation: true,
        });
      expect(okRes.status).toBe(201);
      expect('moroccanName' in okRes.body.species).toBe(false);
      expect('minLegalSizeCm' in okRes.body.species).toBe(false);
    });
  });

  describe('3. Verrouillage optimiste, Idempotency-Key et unicité partielle', () => {
    it('rejoue la même réponse sur Idempotency-Key identique et rejette un payload différent avec 409', async () => {
      const c = seedPendingCandidate(repo, { scientificName: 'Boops boops' });
      const other = seedPendingCandidate(repo, { scientificName: 'Oblada melanura' });

      await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', 'idem-approve-001')
        .send({ expectedVersion: 1, note: 'Approuvé pour publication.' });

      // Replay same key + same payload -> 200 without duplicating event
      const replayApprove = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', 'idem-approve-001')
        .send({ expectedVersion: 1, note: 'Approuvé pour publication.' });
      expect(replayApprove.status).toBe(200);
      expect(replayApprove.body.candidate.status).toBe('APPROVED');
      expect(repo.listReviewEventsByCandidate(c.id)).toHaveLength(2); // CREATED + APPROVED

      // Same key + different note -> 409
      const diffPayload = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', 'idem-approve-001')
        .send({ expectedVersion: 1, note: 'Note différente.' });
      expect(diffPayload.status).toBe(409);

      // Same key reused on different candidate -> 409
      const diffCandidate = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${other.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', 'idem-approve-001')
        .send({ expectedVersion: 1, note: 'Approuvé pour publication.' });
      expect(diffCandidate.status).toBe(409);

      // Publish idempotent replay returns 201 and never creates a second species
      const pubPayload = {
        expectedVersion: 2,
        speciesId: 'boops-boops-test',
        fishingProfile: VALID_PROFILE,
        editorialConfirmation: true,
      };
      const pub1 = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', 'idem-publish-001')
        .send(pubPayload);
      const pub2 = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', 'idem-publish-001')
        .send(pubPayload);

      expect(pub1.status).toBe(201);
      expect(pub2.status).toBe(201);
      expect(pub2.body).toEqual(pub1.body);
      expect(repo.listReviewEventsByCandidate(c.id)).toHaveLength(3);
    });

    it('rejette un expectedVersion périmé et mappe la collision d’unicité partielle lors du reopen en 409', async () => {
      const c1 = seedPendingCandidate(repo, { scientificName: 'Trachurus trachurus', externalId: '777777' });

      // Stale version -> 409
      const staleRes = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c1.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 2 });
      expect(staleRes.status).toBe(409);

      // Reject c1 so uq_taxonomy_candidates_primary_ext releases ('worms', '777777')
      await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c1.id}/reject`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 1, reasonCode: 'SOURCE_ERROR', note: 'Doublon temporaire.' });

      // Create active c2 with same (primary_source_id, primary_external_id)
      seedPendingCandidate(repo, { scientificName: 'Trachurus trachurus', externalId: '777777' });

      // Reopening c1 hits partial UNIQUE index and MUST return 409 (not 500)
      const reopenCollide = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c1.id}/reopen`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 2, note: 'Réouverture conflictuelle.' });
      expect(reopenCollide.status).toBe(409);
    });

    it('garantit l’immuabilité SQLite des événements d’audit (UPDATE/DELETE bloqués)', async () => {
      const c = seedPendingCandidate(repo);
      const events = repo.listReviewEventsByCandidate(c.id);
      expect(events).toHaveLength(1);

      expect(() =>
        db.prepare("UPDATE taxonomy_review_events SET note = 'tampered' WHERE id = ?").run(events[0].id)
      ).toThrow();
      expect(() =>
        db.prepare('DELETE FROM taxonomy_review_events WHERE id = ?').run(events[0].id)
      ).toThrow();
    });
  });

  describe('4. ENC-04-R1 — Contraintes exactes fishingProfileSchema (§8.3.8) et scénario de republication après retrait', () => {
    async function seedApprovedCandidate(scientificName: string) {
      const c = seedPendingCandidate(repo, { scientificName });
      const res = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 1 });
      expect(res.status).toBe(200);
      return c;
    }

    it('accepte les bornes exactes de la section 8.3.8 (temp -2, vent 200, 20 appâts, appât 80 car., minLegalSizeCm > 0)', async () => {
      const c1 = await seedApprovedCandidate('Atherina boyeri');
      const baits20 = Array.from({ length: 20 }, (_, i) =>
        i === 0 ? 'a'.repeat(80) : `Appat ${i + 1}`
      );
      const res = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c1.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 2,
          speciesId: 'boundary-valid-profile',
          fishingProfile: {
            ...VALID_PROFILE,
            preferredBait: baits20,
            optimalWaterTempMin: -2,
            optimalWaterTempMax: 40,
            optimalWindMaxKmh: 200,
            description: 'D'.repeat(20),
            minLegalSizeCm: 0.5,
            minLegalSizeReference: 'Ref05',
          },
          editorialConfirmation: true,
        });

      expect(res.status).toBe(201);
      expect(res.body.species.optimalWaterTempMin).toBe(-2);
      expect(res.body.species.optimalWindMaxKmh).toBe(200);
      expect(res.body.species.preferredBait).toHaveLength(20);
      expect(res.body.species.preferredBait[0]).toHaveLength(80);
      expect(res.body.species.minLegalSizeCm).toBe(0.5);
    });

    it('rejette toutes les valeurs hors bornes et clés inconnues sur fishingProfile (§8.3.8)', async () => {
      const c = await seedApprovedCandidate('Mullus surmuletus');
      const publish = (fishingProfile: Record<string, unknown>) =>
        request(app)
          .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({
            expectedVersion: 2,
            speciesId: 'boundary-invalid-profile',
            fishingProfile,
            editorialConfirmation: true,
          });

      // 21 appâts
      expect((await publish({ ...VALID_PROFILE, preferredBait: Array(21).fill('Crevette') })).status).toBe(400);
      // appât de 81 caractères
      expect((await publish({ ...VALID_PROFILE, preferredBait: ['x'.repeat(81)] })).status).toBe(400);
      // température < -2
      expect((await publish({ ...VALID_PROFILE, optimalWaterTempMin: -2.1 })).status).toBe(400);
      // vent > 200
      expect((await publish({ ...VALID_PROFILE, optimalWindMaxKmh: 200.1 })).status).toBe(400);
      // description de 19 caractères
      expect((await publish({ ...VALID_PROFILE, description: 'a'.repeat(19) })).status).toBe(400);
      // référence légale de 4 caractères
      expect((await publish({ ...VALID_PROFILE, minLegalSizeReference: 'Ref4' })).status).toBe(400);
      // référence légale de 301 caractères
      expect((await publish({ ...VALID_PROFILE, minLegalSizeReference: 'r'.repeat(301) })).status).toBe(400);
      // minLegalSizeCm <= 0
      expect((await publish({ ...VALID_PROFILE, minLegalSizeCm: 0 })).status).toBe(400);
      // minLegalSizeCm sans référence légale
      const { minLegalSizeReference: _omit, ...withoutLegalRef } = VALID_PROFILE;
      expect((await publish(withoutLegalRef)).status).toBe(400);
      // température min > max
      expect(
        (await publish({ ...VALID_PROFILE, optimalWaterTempMin: 18, optimalWaterTempMax: 17 })).status
      ).toBe(400);
      // propriété inconnue dans fishingProfile (.strict())
      expect((await publish({ ...VALID_PROFILE, unexpectedKey: 'forbidden' })).status).toBe(400);
    });

    it('interdit toute republication après retrait (ENC-04-R2), préserve le rejeu idempotent initial et ne crée aucun effet de bord', async () => {
      const c = await seedApprovedCandidate('Lithognathus mormyrus');
      const speciesCountBefore = (
        db.prepare('SELECT COUNT(*) AS count FROM fish_species').get() as { count: number }
      ).count;
      const firstPublishPayload = {
        expectedVersion: 2,
        speciesId: 'repub-species-a',
        fishingProfile: VALID_PROFILE,
        editorialConfirmation: true,
      };

      // 1. Première publication sous speciesId A avec clé d’idempotence
      const pubA = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', 'idem-repub-original')
        .send(firstPublishPayload);
      expect(pubA.status).toBe(201);
      expect(pubA.body.candidate.publishedSpeciesId).toBe('repub-species-a');

      // 2. Retrait PUBLISHED -> WITHDRAWN
      const withdraw = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/withdraw`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 3,
          reasonCode: 'EDITORIAL_CORRECTION',
          note: 'Retrait pour vérification de l’invariant ENC-04-R2.',
        });
      expect(withdraw.status).toBe(200);
      expect(withdraw.body.candidate.publishedSpeciesId).toBe('repub-species-a');

      // 3. Réouverture WITHDRAWN -> PENDING_REVIEW
      const reopen = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/reopen`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 4,
          reasonCode: 'CORRECTION',
          note: 'Réouverture post-retrait pour revue éditoriale.',
        });
      expect(reopen.status).toBe(200);
      expect(reopen.body.candidate.publishedSpeciesId).toBe('repub-species-a');

      // 4. Approbation PENDING_REVIEW -> APPROVED
      const reapprove = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 5 });
      expect(reapprove.status).toBe(200);
      expect(reapprove.body.candidate.publishedSpeciesId).toBe('repub-species-a');
      expect(reapprove.body.candidate.rowVersion).toBe(6);

      // 5. Rejeu légitime de la première publication avec sa clé initiale -> HTTP 201 identique
      const replayOriginal = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', 'idem-repub-original')
        .send(firstPublishPayload);
      expect(replayOriginal.status).toBe(201);
      expect(replayOriginal.body).toEqual(pubA.body);

      // 6. Seconde publication sous speciesId B sans Idempotency-Key -> HTTP 409
      const pubBNoKey = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 6,
          speciesId: 'repub-species-b',
          fishingProfile: { ...VALID_PROFILE, commonName: 'Nom modifié interdit' },
          editorialConfirmation: true,
        });
      expect(pubBNoKey.status).toBe(409);

      // 7. Seconde publication sous speciesId B avec nouvelle Idempotency-Key -> HTTP 409
      const pubBNewKey = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Idempotency-Key', 'idem-repub-second')
        .send({
          expectedVersion: 6,
          speciesId: 'repub-species-b',
          fishingProfile: { ...VALID_PROFILE, commonName: 'Nom modifié interdit' },
          editorialConfirmation: true,
        });
      expect(pubBNewKey.status).toBe(409);

      // 8. Tentative de republication sous le même speciesId A sans la clé initiale -> HTTP 409
      const pubASameId = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 6,
          speciesId: 'repub-species-a',
          fishingProfile: { ...VALID_PROFILE, commonName: 'Ecrasement interdit' },
          editorialConfirmation: true,
        });
      expect(pubASameId.status).toBe(409);

      // 9. Vérification directe au niveau transactionnel du repository SQLite
      const directRepoResult = repo.publishCandidateAtomically({
        candidateId: c.id,
        expectedVersion: 6,
        speciesId: 'repub-species-direct',
        fishingProfile: VALID_PROFILE,
        actorUserId: adminUserId,
        actorRoleSnapshot: 'ADMIN',
      });
      expect(directRepoResult).toEqual({
        outcome: 'CONFLICT',
        reason: 'ALREADY_PUBLISHED',
      });

      // 10. Aucun effet de bord après les refus
      const afterCandidate = repo.getCandidateById(c.id)!;
      expect(afterCandidate.status).toBe('APPROVED');
      expect(afterCandidate.rowVersion).toBe(6);
      expect(afterCandidate.publishedSpeciesId).toBe('repub-species-a');

      expect(repo.speciesExistsById('repub-species-a')).toBe(true);
      expect(repo.speciesExistsById('repub-species-b')).toBe(false);
      expect(repo.speciesExistsById('repub-species-direct')).toBe(false);

      const speciesRowA = db
        .prepare('SELECT common_name FROM fish_species WHERE id = ?')
        .get('repub-species-a') as { common_name: string };
      expect(speciesRowA.common_name).toBe(VALID_PROFILE.commonName);

      const speciesCountAfter = (
        db.prepare('SELECT COUNT(*) AS count FROM fish_species').get() as { count: number }
      ).count;
      expect(speciesCountAfter).toBe(speciesCountBefore + 1);

      const publishedEvents = repo
        .listReviewEventsByCandidate(c.id)
        .filter((e) => e.eventType === 'PUBLISHED');
      expect(publishedEvents).toHaveLength(1);
      expect(publishedEvents[0].publishedSpeciesId).toBe('repub-species-a');

      // La clé refusée ne doit pas être enregistrée dans idempotency_keys
      const rejectedIdem = db
        .prepare('SELECT COUNT(*) AS count FROM idempotency_keys WHERE idempotency_key = ?')
        .get('idem-repub-second') as { count: number };
      expect(rejectedIdem.count).toBe(0);
    });

    it('garantit qu’une seule publication réussit lors de deux requêtes concurrentes sur le même candidat', async () => {
      const c = await seedApprovedCandidate('Dentex macrophthalmus');
      const speciesCountBefore = (
        db.prepare('SELECT COUNT(*) AS count FROM fish_species').get() as { count: number }
      ).count;

      const [res1, res2] = await Promise.all([
        request(app)
          .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
          .set('Authorization', `Bearer ${adminToken}`)
          .set('Idempotency-Key', 'idem-concurrent-a')
          .send({
            expectedVersion: 2,
            speciesId: 'concurrent-species-a',
            fishingProfile: VALID_PROFILE,
            editorialConfirmation: true,
          }),
        request(app)
          .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
          .set('Authorization', `Bearer ${adminToken}`)
          .set('Idempotency-Key', 'idem-concurrent-b')
          .send({
            expectedVersion: 2,
            speciesId: 'concurrent-species-b',
            fishingProfile: VALID_PROFILE,
            editorialConfirmation: true,
          }),
      ]);

      expect([res1.status, res2.status].sort((a, b) => a - b)).toEqual([201, 409]);

      const speciesCountAfter = (
        db.prepare('SELECT COUNT(*) AS count FROM fish_species').get() as { count: number }
      ).count;
      expect(speciesCountAfter).toBe(speciesCountBefore + 1);

      const existsA = repo.speciesExistsById('concurrent-species-a');
      const existsB = repo.speciesExistsById('concurrent-species-b');
      expect(existsA !== existsB).toBe(true);

      const publishedEvents = repo
        .listReviewEventsByCandidate(c.id)
        .filter((e) => e.eventType === 'PUBLISHED');
      expect(publishedEvents).toHaveLength(1);
    });

    it('applique BEGIN IMMEDIATE à la transaction racine de publish() (création, rejeu et conflit payload)', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-enc04r2-imm-'));
      const tempDbPath = path.join(tempDir, 'publish-imm.db');
      const sqlLog: string[] = [];
      closeDatabase();
      const tracedDb = new Database(tempDbPath, {
        verbose: (message) => {
          sqlLog.push(String(message).trim());
        },
      });
      tracedDb.pragma('journal_mode = WAL');
      setDatabaseForTesting(tracedDb);

      try {
        expect(tracedDb.pragma('journal_mode', { simple: true })).toBe('wal');
        expect(tracedDb.pragma('busy_timeout', { simple: true })).toBe(5000);

        tracedDb
          .prepare(
            "INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, 'ADMIN', ?)"
          )
          .run('imm-admin', 'imm-admin@example.com', 'hash', 'Imm Admin', TS);

        const fileRepo = new TaxonomyRepository(tracedDb);
        const created = seedPendingCandidate(fileRepo, {
          scientificName: 'Pagrus pagrus test',
          externalId: '991100',
        });
        const approved = fileRepo.transitionCandidateStatusAtomic({
          candidateId: created.id,
          fromStatus: 'PENDING_REVIEW',
          toStatus: 'APPROVED',
          expectedVersion: 1,
          eventType: 'APPROVED',
          actorUserId: 'imm-admin',
          actorRoleSnapshot: 'ADMIN',
          decidedAtUtc: TS,
        });
        expect(approved).not.toBeNull();

        const reviewService = new TaxonomyReviewService({ repository: fileRepo });
        const publishInput = {
          candidateId: created.id,
          expectedVersion: 2,
          speciesId: 'imm-root-species-a',
          fishingProfile: VALID_PROFILE,
          editorialConfirmation: true,
          actor: { userId: 'imm-admin', role: 'ADMIN', requestId: 'req-imm-1' },
          idempotencyKey: 'idem-imm-root-1',
        };

        // 1. Création initiale : transaction racine BEGIN IMMEDIATE englobant lecture clé + écritures + COMMIT
        sqlLog.length = 0;
        const first = reviewService.publish(publishInput);
        expect(first.status).toBe(201);

        const rootBeginIdx = sqlLog.indexOf('BEGIN IMMEDIATE');
        const readKeyIdx = sqlLog.findIndex(
          (s) => s.startsWith('SELECT') && s.includes('FROM idempotency_keys')
        );
        const insertSpeciesIdx = sqlLog.findIndex((s) => s.includes('INSERT INTO fish_species'));
        const updateCandIdx = sqlLog.findIndex((s) => s.includes('UPDATE taxonomy_candidates'));
        const insertEventIdx = sqlLog.findIndex((s) =>
          s.includes('INSERT INTO taxonomy_review_events')
        );
        const insertKeyIdx = sqlLog.findIndex((s) => s.includes('INSERT INTO idempotency_keys'));
        const commitIdx = sqlLog.indexOf('COMMIT');

        expect(rootBeginIdx).toBe(0);
        expect(sqlLog).not.toContain('BEGIN');
        expect(readKeyIdx).toBeGreaterThan(rootBeginIdx);
        expect(insertSpeciesIdx).toBeGreaterThan(readKeyIdx);
        expect(updateCandIdx).toBeGreaterThan(insertSpeciesIdx);
        expect(insertEventIdx).toBeGreaterThan(updateCandIdx);
        expect(insertKeyIdx).toBeGreaterThan(insertEventIdx);
        expect(commitIdx).toBeGreaterThan(insertKeyIdx);

        // 2. Rejeu exact : résolu sous BEGIN IMMEDIATE avant toute écriture de publication
        sqlLog.length = 0;
        const replay = reviewService.publish(publishInput);
        expect(replay.status).toBe(201);
        expect(replay.body).toEqual(first.body);
        expect(sqlLog[0]).toBe('BEGIN IMMEDIATE');
        expect(sqlLog).not.toContain('BEGIN');
        expect(sqlLog.some((s) => s.includes('INSERT INTO fish_species'))).toBe(false);
        expect(sqlLog.some((s) => s.includes('INSERT INTO taxonomy_review_events'))).toBe(false);

        // 3. Même clé avec payload différent -> 409 sous BEGIN IMMEDIATE sans nouvelle espèce
        sqlLog.length = 0;
        const mismatch = reviewService.publish({
          ...publishInput,
          speciesId: 'imm-root-species-b',
        });
        expect(mismatch.status).toBe(409);
        expect(sqlLog[0]).toBe('BEGIN IMMEDIATE');
        expect(sqlLog).not.toContain('BEGIN');
        expect(sqlLog.some((s) => s.includes('INSERT INTO fish_species'))).toBe(false);

        // 4. Nouvelle clé après publication -> ReviewConflictError (409), sans clé enregistrée
        sqlLog.length = 0;
        expect(() =>
          reviewService.publish({
            ...publishInput,
            speciesId: 'imm-root-species-c',
            idempotencyKey: 'idem-imm-root-rejected',
          })
        ).toThrow(ReviewConflictError);
        expect(sqlLog[0]).toBe('BEGIN IMMEDIATE');
        expect(sqlLog).not.toContain('BEGIN');
        expect(sqlLog.indexOf('ROLLBACK')).toBeGreaterThan(0);

        const rejectedKeyCount = (
          tracedDb
            .prepare('SELECT COUNT(*) AS count FROM idempotency_keys WHERE idempotency_key = ?')
            .get('idem-imm-root-rejected') as { count: number }
        ).count;
        expect(rejectedKeyCount).toBe(0);
      } finally {
        closeDatabase();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('sérialise deux publications concurrentes via deux connexions SQLite indépendantes sur le même fichier WAL', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-enc04r2-wal-'));
      const tempDbPath = path.join(tempDir, 'concurrent-publish.db');

      closeDatabase();
      const setupDb = getDatabase(tempDbPath);
      expect(setupDb.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(setupDb.pragma('busy_timeout', { simple: true })).toBe(5000);

      setupDb
        .prepare(
          "INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, 'ADMIN', ?)"
        )
        .run('wal-admin', 'wal-admin@example.com', 'hash', 'WAL Admin', TS);

      const setupRepo = new TaxonomyRepository(setupDb);
      const created = seedPendingCandidate(setupRepo, {
        scientificName: 'Umbrina cirrosa test',
        externalId: '992200',
      });
      setupRepo.transitionCandidateStatusAtomic({
        candidateId: created.id,
        fromStatus: 'PENDING_REVIEW',
        toStatus: 'APPROVED',
        expectedVersion: 1,
        eventType: 'APPROVED',
        actorUserId: 'wal-admin',
        actorRoleSnapshot: 'ADMIN',
        decidedAtUtc: TS,
      });

      const speciesCountBefore = (
        setupDb.prepare('SELECT COUNT(*) AS count FROM fish_species').get() as { count: number }
      ).count;

      const workerScript = `
        import readline from 'readline';
        import { getDatabase, closeDatabase } from './src/data/database.ts';
        import { TaxonomyRepository } from './src/data/taxonomyRepository.ts';
        import { TaxonomyReviewService } from './src/services/encyclopedia/taxonomyReviewService.ts';

        const cfg = JSON.parse(process.argv[1]);
        const db = getDatabase(cfg.dbPath);
        const service = new TaxonomyReviewService({ repository: new TaxonomyRepository(db) });

        const rl = readline.createInterface({ input: process.stdin });
        process.stdout.write('READY\\n');

        rl.once('line', () => {
          try {
            const outcome = service.publish({
              candidateId: cfg.candidateId,
              expectedVersion: 2,
              speciesId: cfg.speciesId,
              fishingProfile: cfg.fishingProfile,
              editorialConfirmation: true,
              actor: { userId: 'wal-admin', role: 'ADMIN', requestId: cfg.requestId },
              idempotencyKey: cfg.idempotencyKey,
            });
            process.stdout.write(JSON.stringify({ ok: true, status: outcome.status, speciesId: cfg.speciesId }) + '\\n');
          } catch (err) {
            process.stdout.write(JSON.stringify({
              ok: false,
              status: err && typeof err.statusCode === 'number' ? err.statusCode : 500,
              errorName: err && err.name ? err.name : 'Error',
              errorMessage: err && err.message ? err.message : String(err),
              speciesId: cfg.speciesId,
            }) + '\\n');
          } finally {
            closeDatabase();
            rl.close();
          }
        });
      `;

      const spawnWorker = (cfg: {
        dbPath: string;
        candidateId: string;
        speciesId: string;
        idempotencyKey: string;
        requestId: string;
        fishingProfile: typeof VALID_PROFILE;
      }) => {
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', '--input-type=module', '-e', workerScript, JSON.stringify(cfg)],
          {
            cwd: process.cwd(),
            env: { ...process.env, NODE_ENV: 'test' },
            stdio: ['pipe', 'pipe', 'pipe'],
          }
        );

        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
        });

        const ready = new Promise<void>((resolve, reject) => {
          let buf = '';
          const onData = (chunk: Buffer) => {
            buf += chunk.toString();
            if (buf.includes('READY\n')) {
              child.stdout.off('data', onData);
              resolve();
            }
          };
          child.stdout.on('data', onData);
          child.once('error', reject);
          child.once('exit', (code) => {
            if (!buf.includes('READY\n')) {
              reject(new Error(`Worker exited before READY (code ${code}): ${stderr}`));
            }
          });
        });

        const result = new Promise<{
          ok: boolean;
          status: number;
          errorName?: string;
          errorMessage?: string;
          speciesId: string;
        }>((resolve, reject) => {
          let out = '';
          child.stdout.on('data', (chunk) => {
            out += chunk.toString();
          });
          child.once('error', reject);
          child.once('close', (code) => {
            const lines = out
              .trim()
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l.startsWith('{'));
            if (lines.length === 0) {
              reject(new Error(`Worker produced no JSON result (code ${code}): ${out} ${stderr}`));
              return;
            }
            resolve(JSON.parse(lines[lines.length - 1]));
          });
        });

        return { child, ready, result };
      };

      try {
        const workerA = spawnWorker({
          dbPath: tempDbPath,
          candidateId: created.id,
          speciesId: 'wal-concurrent-species-a',
          idempotencyKey: 'idem-wal-concurrent-a',
          requestId: 'req-wal-a',
          fishingProfile: VALID_PROFILE,
        });
        const workerB = spawnWorker({
          dbPath: tempDbPath,
          candidateId: created.id,
          speciesId: 'wal-concurrent-species-b',
          idempotencyKey: 'idem-wal-concurrent-b',
          requestId: 'req-wal-b',
          fishingProfile: VALID_PROFILE,
        });

        await Promise.all([workerA.ready, workerB.ready]);
        workerA.child.stdin.write('GO\n');
        workerB.child.stdin.write('GO\n');
        workerA.child.stdin.end();
        workerB.child.stdin.end();

        const [resA, resB] = await Promise.all([workerA.result, workerB.result]);
        const sorted = [resA, resB].sort((x, y) => x.status - y.status);
        const winner = sorted[0];
        const loser = sorted[1];

        expect(winner.status).toBe(201);
        expect(loser.status).toBe(409);
        expect(loser.errorName).toBe('ReviewConflictError');

        const speciesCountAfter = (
          setupDb.prepare('SELECT COUNT(*) AS count FROM fish_species').get() as { count: number }
        ).count;
        expect(speciesCountAfter).toBe(speciesCountBefore + 1);

        const winnerSpeciesExists = setupRepo.speciesExistsById(winner.speciesId);
        const loserSpeciesExists = setupRepo.speciesExistsById(loser.speciesId);
        expect(winnerSpeciesExists).toBe(true);
        expect(loserSpeciesExists).toBe(false);

        const publishedEvents = setupRepo
          .listReviewEventsByCandidate(created.id)
          .filter((e) => e.eventType === 'PUBLISHED');
        expect(publishedEvents).toHaveLength(1);
        expect(publishedEvents[0].publishedSpeciesId).toBe(winner.speciesId);

        const updatedCandidate = setupRepo.getCandidateById(created.id)!;
        expect(updatedCandidate.status).toBe('PUBLISHED');
        expect(updatedCandidate.rowVersion).toBe(3);
        expect(updatedCandidate.publishedSpeciesId).toBe(winner.speciesId);

        const winnerKey = winner.speciesId.endsWith('-a')
          ? 'idem-wal-concurrent-a'
          : 'idem-wal-concurrent-b';
        const loserKey = winnerKey === 'idem-wal-concurrent-a'
          ? 'idem-wal-concurrent-b'
          : 'idem-wal-concurrent-a';

        const winnerKeyCount = (
          setupDb
            .prepare('SELECT COUNT(*) AS count FROM idempotency_keys WHERE idempotency_key = ?')
            .get(winnerKey) as { count: number }
        ).count;
        const loserKeyCount = (
          setupDb
            .prepare('SELECT COUNT(*) AS count FROM idempotency_keys WHERE idempotency_key = ?')
            .get(loserKey) as { count: number }
        ).count;
        expect(winnerKeyCount).toBe(1);
        expect(loserKeyCount).toBe(0);
      } finally {
        closeDatabase();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('5. ENC-04-CORR — Publication racine IMMEDIATE sans clé et intégrité historique V9', () => {
    it('applique BEGIN IMMEDIATE à la transaction racine de publish() même sans Idempotency-Key', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-enc04corr-nokey-imm-'));
      const tempDbPath = path.join(tempDir, 'publish-nokey-imm.db');
      const sqlLog: string[] = [];
      closeDatabase();
      const tracedDb = new Database(tempDbPath, {
        verbose: (message) => {
          sqlLog.push(String(message).trim());
        },
      });
      tracedDb.pragma('journal_mode = WAL');
      setDatabaseForTesting(tracedDb);

      try {
        tracedDb
          .prepare(
            "INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, 'ADMIN', ?)"
          )
          .run('nokey-admin', 'nokey-admin@example.com', 'hash', 'NoKey Admin', TS);

        const fileRepo = new TaxonomyRepository(tracedDb);
        const created = seedPendingCandidate(fileRepo, {
          scientificName: 'Mullus surmuletus test',
          externalId: '993300',
        });
        fileRepo.transitionCandidateStatusAtomic({
          candidateId: created.id,
          fromStatus: 'PENDING_REVIEW',
          toStatus: 'APPROVED',
          expectedVersion: 1,
          eventType: 'APPROVED',
          actorUserId: 'nokey-admin',
          actorRoleSnapshot: 'ADMIN',
          decidedAtUtc: TS,
        });

        const reviewService = new TaxonomyReviewService({ repository: fileRepo });
        sqlLog.length = 0;

        const outcome = reviewService.publish({
          candidateId: created.id,
          expectedVersion: 2,
          speciesId: 'nokey-imm-species-a',
          fishingProfile: VALID_PROFILE,
          editorialConfirmation: true,
          actor: { userId: 'nokey-admin', role: 'ADMIN', requestId: 'req-nokey-1' },
        });
        expect(outcome.status).toBe(201);

        // La toute première instruction SQL doit être BEGIN IMMEDIATE (pas BEGIN différé)
        expect(sqlLog[0]).toBe('BEGIN IMMEDIATE');
        expect(sqlLog).not.toContain('BEGIN');

        const readCandidateIdx = sqlLog.findIndex(
          (s) => s.startsWith('SELECT') && s.includes('FROM taxonomy_candidates')
        );
        const insertSpeciesIdx = sqlLog.findIndex((s) => s.includes('INSERT INTO fish_species'));
        const updateCandIdx = sqlLog.findIndex((s) => s.includes('UPDATE taxonomy_candidates'));
        const insertEventIdx = sqlLog.findIndex((s) =>
          s.includes('INSERT INTO taxonomy_review_events')
        );
        const commitIdx = sqlLog.indexOf('COMMIT');

        expect(readCandidateIdx).toBeGreaterThan(0);
        expect(insertSpeciesIdx).toBeGreaterThan(readCandidateIdx);
        expect(updateCandIdx).toBeGreaterThan(insertSpeciesIdx);
        expect(insertEventIdx).toBeGreaterThan(updateCandIdx);
        expect(commitIdx).toBeGreaterThan(insertEventIdx);
      } finally {
        closeDatabase();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('sérialise deux publications concurrentes SANS Idempotency-Key via deux connexions SQLite indépendantes en WAL sans SQLITE_BUSY_SNAPSHOT', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-enc04corr-wal-nokey-'));
      const tempDbPath = path.join(tempDir, 'concurrent-publish-nokey.db');

      closeDatabase();
      const setupDb = getDatabase(tempDbPath);
      expect(setupDb.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(setupDb.pragma('busy_timeout', { simple: true })).toBe(5000);

      setupDb
        .prepare(
          "INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, 'ADMIN', ?)"
        )
        .run('wal-nokey-admin', 'wal-nokey-admin@example.com', 'hash', 'WAL NoKey Admin', TS);

      const setupRepo = new TaxonomyRepository(setupDb);
      const created = seedPendingCandidate(setupRepo, {
        scientificName: 'Solea solea test',
        externalId: '994400',
      });
      setupRepo.transitionCandidateStatusAtomic({
        candidateId: created.id,
        fromStatus: 'PENDING_REVIEW',
        toStatus: 'APPROVED',
        expectedVersion: 1,
        eventType: 'APPROVED',
        actorUserId: 'wal-nokey-admin',
        actorRoleSnapshot: 'ADMIN',
        decidedAtUtc: TS,
      });

      const speciesCountBefore = (
        setupDb.prepare('SELECT COUNT(*) AS count FROM fish_species').get() as { count: number }
      ).count;

      const workerScript = `
        import readline from 'readline';
        import { getDatabase, closeDatabase } from './src/data/database.ts';
        import { TaxonomyRepository } from './src/data/taxonomyRepository.ts';
        import { TaxonomyReviewService } from './src/services/encyclopedia/taxonomyReviewService.ts';

        const cfg = JSON.parse(process.argv[1]);
        const db = getDatabase(cfg.dbPath);
        const service = new TaxonomyReviewService({ repository: new TaxonomyRepository(db) });

        const rl = readline.createInterface({ input: process.stdin });
        process.stdout.write('READY\\n');

        rl.once('line', () => {
          try {
            const outcome = service.publish({
              candidateId: cfg.candidateId,
              expectedVersion: 2,
              speciesId: cfg.speciesId,
              fishingProfile: cfg.fishingProfile,
              editorialConfirmation: true,
              actor: { userId: 'wal-nokey-admin', role: 'ADMIN', requestId: cfg.requestId },
            });
            process.stdout.write(JSON.stringify({ ok: true, status: outcome.status, speciesId: cfg.speciesId }) + '\\n');
          } catch (err) {
            process.stdout.write(JSON.stringify({
              ok: false,
              status: err && typeof err.statusCode === 'number' ? err.statusCode : 500,
              errorName: err && err.name ? err.name : 'Error',
              errorCode: err && err.code ? err.code : null,
              errorMessage: err && err.message ? err.message : String(err),
              speciesId: cfg.speciesId,
            }) + '\\n');
          } finally {
            closeDatabase();
            rl.close();
          }
        });
      `;

      const spawnWorker = (cfg: {
        dbPath: string;
        candidateId: string;
        speciesId: string;
        requestId: string;
        fishingProfile: typeof VALID_PROFILE;
      }) => {
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', '--input-type=module', '-e', workerScript, JSON.stringify(cfg)],
          {
            cwd: process.cwd(),
            env: { ...process.env, NODE_ENV: 'test' },
            stdio: ['pipe', 'pipe', 'pipe'],
          }
        );

        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
        });

        const ready = new Promise<void>((resolve, reject) => {
          let buf = '';
          const onData = (chunk: Buffer) => {
            buf += chunk.toString();
            if (buf.includes('READY\n')) {
              child.stdout.off('data', onData);
              resolve();
            }
          };
          child.stdout.on('data', onData);
          child.once('error', reject);
          child.once('exit', (code) => {
            if (!buf.includes('READY\n')) {
              reject(new Error(`Worker exited before READY (code ${code}): ${stderr}`));
            }
          });
        });

        const result = new Promise<{
          ok: boolean;
          status: number;
          errorName?: string;
          errorCode?: string | null;
          errorMessage?: string;
          speciesId: string;
        }>((resolve, reject) => {
          let out = '';
          child.stdout.on('data', (chunk) => {
            out += chunk.toString();
          });
          child.once('error', reject);
          child.once('close', (code) => {
            const lines = out
              .trim()
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l.startsWith('{'));
            if (lines.length === 0) {
              reject(new Error(`Worker produced no JSON result (code ${code}): ${out} ${stderr}`));
              return;
            }
            resolve(JSON.parse(lines[lines.length - 1]));
          });
        });

        return { child, ready, result };
      };

      try {
        const workerA = spawnWorker({
          dbPath: tempDbPath,
          candidateId: created.id,
          speciesId: 'wal-nokey-species-a',
          requestId: 'req-wal-nokey-a',
          fishingProfile: VALID_PROFILE,
        });
        const workerB = spawnWorker({
          dbPath: tempDbPath,
          candidateId: created.id,
          speciesId: 'wal-nokey-species-b',
          requestId: 'req-wal-nokey-b',
          fishingProfile: VALID_PROFILE,
        });

        await Promise.all([workerA.ready, workerB.ready]);
        workerA.child.stdin.write('GO\n');
        workerB.child.stdin.write('GO\n');
        workerA.child.stdin.end();
        workerB.child.stdin.end();

        const [resA, resB] = await Promise.all([workerA.result, workerB.result]);
        expect(resA.errorCode).not.toBe('SQLITE_BUSY_SNAPSHOT');
        expect(resB.errorCode).not.toBe('SQLITE_BUSY_SNAPSHOT');
        expect(resA.errorMessage ?? '').not.toContain('SQLITE_BUSY_SNAPSHOT');
        expect(resB.errorMessage ?? '').not.toContain('SQLITE_BUSY_SNAPSHOT');
        expect(resA.status).not.toBe(500);
        expect(resB.status).not.toBe(500);

        const sorted = [resA, resB].sort((x, y) => x.status - y.status);
        const winner = sorted[0];
        const loser = sorted[1];

        expect(winner.status).toBe(201);
        expect(loser.status).toBe(409);
        expect(loser.errorName).toBe('ReviewConflictError');

        const speciesCountAfter = (
          setupDb.prepare('SELECT COUNT(*) AS count FROM fish_species').get() as { count: number }
        ).count;
        expect(speciesCountAfter).toBe(speciesCountBefore + 1);
        expect(setupRepo.speciesExistsById(winner.speciesId)).toBe(true);
        expect(setupRepo.speciesExistsById(loser.speciesId)).toBe(false);

        const publishedEvents = setupRepo
          .listReviewEventsByCandidate(created.id)
          .filter((e) => e.eventType === 'PUBLISHED');
        expect(publishedEvents).toHaveLength(1);
        expect(publishedEvents[0].publishedSpeciesId).toBe(winner.speciesId);

        const updatedCandidate = setupRepo.getCandidateById(created.id)!;
        expect(updatedCandidate.status).toBe('PUBLISHED');
        expect(updatedCandidate.rowVersion).toBe(3);
        expect(updatedCandidate.publishedSpeciesId).toBe(winner.speciesId);
      } finally {
        closeDatabase();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('protège la référence historique published_species_id contre la suppression de l’espèce officielle et empêche toute republication (scénario complet 9 étapes)', async () => {
      const pending = seedPendingCandidate(repo, {
        scientificName: 'Sarda sarda',
        externalId: '995500',
      });
      const initialApprove = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${pending.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 1 });
      expect(initialApprove.status).toBe(200);
      const c = repo.getCandidateById(pending.id)!;
      const speciesCountBefore = (
        db.prepare('SELECT COUNT(*) AS count FROM fish_species').get() as { count: number }
      ).count;

      // 1. Publier un candidat
      const pub = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 2,
          speciesId: 'hist-species-a',
          fishingProfile: VALID_PROFILE,
          editorialConfirmation: true,
        });
      expect(pub.status).toBe(201);
      expect(pub.body.candidate.publishedSpeciesId).toBe('hist-species-a');

      // 2. Retirer le candidat (WITHDRAWN)
      const wd = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/withdraw`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 3,
          reasonCode: 'EDITORIAL_CORRECTION',
          note: 'Retrait pour test d’intégrité historique V9.',
        });
      expect(wd.status).toBe(200);
      expect(wd.body.candidate.status).toBe('WITHDRAWN');
      expect(wd.body.candidate.publishedSpeciesId).toBe('hist-species-a');

      // 3 & 4. Tenter de supprimer l'espèce officielle liée -> bloqué par ON DELETE RESTRICT
      let deleteErr: unknown;
      try {
        db.prepare('DELETE FROM fish_species WHERE id = ?').run('hist-species-a');
      } catch (err) {
        deleteErr = err;
      }
      expect((deleteErr as { code?: string })?.code).toBe('SQLITE_CONSTRAINT_TRIGGER');
      expect((deleteErr as { message?: string })?.message).toBe('FOREIGN KEY constraint failed');
      expect(repo.speciesExistsById('hist-species-a')).toBe(true);

      // 5. Vérifier que published_species_id est toujours conservé (et non modifiable par UPDATE direct)
      expect(repo.getCandidateById(c.id)?.publishedSpeciesId).toBe('hist-species-a');
      let clearErr: unknown;
      try {
        db.prepare('UPDATE taxonomy_candidates SET published_species_id = NULL WHERE id = ?').run(c.id);
      } catch (err) {
        clearErr = err;
      }
      expect((clearErr as { code?: string })?.code).toBe('SQLITE_CONSTRAINT_TRIGGER');
      expect(repo.getCandidateById(c.id)?.publishedSpeciesId).toBe('hist-species-a');

      // 6. Réouvrir le candidat
      const reopen = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/reopen`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 4,
          reasonCode: 'CORRECTION',
          note: 'Réouverture après échec attendu de suppression de l’espèce.',
        });
      expect(reopen.status).toBe(200);
      expect(reopen.body.candidate.publishedSpeciesId).toBe('hist-species-a');

      // 7. Réapprouver le candidat
      const reapprove = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ expectedVersion: 5 });
      expect(reapprove.status).toBe(200);
      expect(reapprove.body.candidate.status).toBe('APPROVED');
      expect(reapprove.body.candidate.publishedSpeciesId).toBe('hist-species-a');
      expect(reapprove.body.candidate.rowVersion).toBe(6);

      // 8 & 9. Tenter une nouvelle publication -> refus contrôlé 409, zéro nouvelle espèce
      const repub = await request(app)
        .post(`/api/v1/encyclopedia/admin/candidates/${c.id}/publish`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          expectedVersion: 6,
          speciesId: 'hist-species-b',
          fishingProfile: { ...VALID_PROFILE, commonName: 'Seconde espèce interdite' },
          editorialConfirmation: true,
        });
      expect(repub.status).toBe(409);

      const speciesCountAfter = (
        db.prepare('SELECT COUNT(*) AS count FROM fish_species').get() as { count: number }
      ).count;
      expect(speciesCountAfter).toBe(speciesCountBefore + 1);
      expect(repo.speciesExistsById('hist-species-a')).toBe(true);
      expect(repo.speciesExistsById('hist-species-b')).toBe(false);

      const publishedEvents = repo
        .listReviewEventsByCandidate(c.id)
        .filter((e) => e.eventType === 'PUBLISHED');
      expect(publishedEvents).toHaveLength(1);
      expect(publishedEvents[0].publishedSpeciesId).toBe('hist-species-a');

      // Compatibilité suppression de compte : supprimer l'ADMIN ne perd ni published_species_id ni les événements d'audit
      expect(() => db.prepare('DELETE FROM users WHERE id = ?').run(adminUserId)).not.toThrow();
      const candAfterUserDelete = repo.getCandidateById(c.id)!;
      expect(candAfterUserDelete.decidedByUserId).toBeNull();
      expect(candAfterUserDelete.publishedSpeciesId).toBe('hist-species-a');
      expect(
        repo.listReviewEventsByCandidate(c.id).filter((e) => e.eventType === 'PUBLISHED')
      ).toHaveLength(1);
    });
  });
});
