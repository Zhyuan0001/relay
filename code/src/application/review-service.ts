import type { Candidate, CandidateCategory, DossierItem, DossierVersion, Scope } from '../domain/types.ts';
import type { EventStore } from '../infrastructure/event-store.ts';
import { unifiedDiff } from '../infrastructure/managed-block-writer.ts';

export class ReviewService {
  private readonly store: EventStore;

  constructor(store: EventStore) {
    this.store = store;
  }

  inbox(workspaceId: string): Array<Candidate & { agents: string[] }> {
    return [
      ...this.store.listCandidates(workspaceId, 'pending'),
      ...this.store.listCandidates(workspaceId, 'conflict'),
    ].map((candidate) => {
      const events = this.store.getEventsByIds(candidate.evidenceEventIds, workspaceId);
      const agents = [...new Set(events.map((event) => event.provenance.agent))];
      return { ...candidate, agents };
    });
  }

  accept(candidateId: string, editedStatement?: string): { item: DossierItem; version: DossierVersion } {
    return this.store.acceptCandidate(candidateId, editedStatement);
  }

  ignore(candidateId: string): void {
    this.store.setCandidateStatus(candidateId, 'ignored');
  }

  batch(candidateIds: string[], action: 'accept' | 'ignore'): {
    processed: number;
    failed: Array<{ candidateId: string; error: string }>;
  } {
    let processed = 0;
    const failed: Array<{ candidateId: string; error: string }> = [];
    for (const candidateId of candidateIds) {
      try {
        if (action === 'accept') this.accept(candidateId);
        else this.ignore(candidateId);
        processed += 1;
      } catch (error) {
        failed.push({ candidateId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { processed, failed };
  }

  merge(candidateId: string, itemId: string): { item: DossierItem; version: DossierVersion } {
    return this.store.mergeCandidateIntoItem(candidateId, itemId);
  }

  rollback(itemId: string, versionNo: number): DossierItem {
    return this.store.rollbackDossierItem(itemId, versionNo);
  }

  manual(
    workspaceId: string,
    category: CandidateCategory,
    statement: string,
    scope: Scope = 'project',
  ): { item: DossierItem; version: DossierVersion } {
    const text = statement.trim();
    if (!text) throw new Error('statement is required');
    return this.store.createManualDossierItem({ workspaceId, category, statement: text, scope });
  }

  dossier(workspaceId: string): DossierItem[] {
    return this.store.listDossier(workspaceId);
  }

  versions(itemId: string): DossierVersion[] {
    return this.store.listDossierVersions(itemId);
  }

  versionsWithDiff(itemId: string): Array<DossierVersion & { diff: string }> {
    const versions = this.store.listDossierVersions(itemId);
    return versions.map((version, index) => ({
      ...version,
      diff: index === 0 ? unifiedDiff('', version.content) : unifiedDiff(versions[index - 1].content, version.content),
    }));
  }
}
