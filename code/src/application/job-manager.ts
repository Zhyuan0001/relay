import { randomUUID } from 'node:crypto';

export type JobStatus = 'running' | 'done' | 'cancelled' | 'error';

export interface JobState {
  id: string;
  kind: string;
  status: JobStatus;
  total: number;
  completed: number;
  events: number;
  message: string;
  cancelRequested: boolean;
  startedAt: string;
  finishedAt?: string;
}

export class JobManager {
  private jobs = new Map<string, JobState>();
  private readonly limit: number;

  constructor(limit = 20) {
    this.limit = limit;
  }

  create(kind: string, total: number): JobState {
    const job: JobState = {
      id: randomUUID(),
      kind,
      status: 'running',
      total,
      completed: 0,
      events: 0,
      message: total ? '准备导入…' : '没有发现可导入的日志来源',
      cancelRequested: false,
      startedAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    this.prune();
    return { ...job };
  }

  get(id: string): JobState | undefined {
    const job = this.jobs.get(id);
    return job ? { ...job } : undefined;
  }

  latest(kind?: string): JobState | undefined {
    const jobs = [...this.jobs.values()].filter((job) => !kind || job.kind === kind);
    const job = jobs[jobs.length - 1];
    return job ? { ...job } : undefined;
  }

  running(kind?: string): JobState | undefined {
    const job = [...this.jobs.values()].find(
      (entry) => entry.status === 'running' && (!kind || entry.kind === kind),
    );
    return job ? { ...job } : undefined;
  }

  update(id: string, patch: Partial<Omit<JobState, 'id' | 'kind' | 'startedAt'>>): JobState | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    Object.assign(job, patch);
    return { ...job };
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'running') return false;
    job.cancelRequested = true;
    job.message = '正在取消…';
    return true;
  }

  isCancelled(id: string): boolean {
    return this.jobs.get(id)?.cancelRequested === true;
  }

  private prune(): void {
    while (this.jobs.size > this.limit) {
      const oldest = this.jobs.keys().next().value;
      if (!oldest) break;
      this.jobs.delete(oldest);
    }
  }
}
