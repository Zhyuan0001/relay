import type { Candidate, CandidateCategory, DossierItem, DossierVersion, Scope } from '../domain/types.ts';
import type { EventStore } from '../infrastructure/event-store.ts';
import { unifiedDiff } from '../infrastructure/managed-block-writer.ts';

export class ReviewService {
  private readonly store: EventStore;

  constructor(store: EventStore) {
    this.store = store;
  }

  inbox(workspaceId: string): Candidate[] {
    return [
      ...this.store.listCandidates(workspaceId, 'pending'),
      ...this.store.listCandidates(workspaceId, 'conflict'),
    ];
  }

  accept(candidateId: string, editedStatement?: string): { item: DossierItem; version: DossierVersion } {
    return this.store.acceptCandidate(candidateId, editedStatement);
  }

  ignore(candidateId: string): void {
    this.store.setCandidateStatus(candidateId, 'ignored');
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
