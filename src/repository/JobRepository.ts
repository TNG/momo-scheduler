import { type MongoClient, MongoServerError } from 'mongodb';

import type { ExecutionInfo } from '../job/ExecutionInfo.js';
import { findLatest } from '../job/findLatest.js';
import { type JobDefinition, toJobDefinition } from '../job/Job.js';
import type { Logger } from '../logging/Logger.js';
import type { JobEntity } from './JobEntity.js';
import { type MomoJobStatus, toMomoJobStatus } from './MomoJobStatus.js';
import { Repository } from './Repository.js';

export const JOBS_COLLECTION_NAME = 'jobs';

/** non-unique index on job name, used by momo versions before the unique index was introduced */
const LEGACY_JOB_NAME_INDEX = 'job_name_index';
export const JOB_NAME_INDEX = 'job_name_unique_index';

const namespaceNotFoundErrorCode = 26;
const indexNotFoundErrorCode = 27;

export class JobRepository extends Repository<JobEntity> {
  private logger: Logger | undefined;

  constructor(mongoClient: MongoClient, collectionPrefix?: string) {
    super(mongoClient, JOBS_COLLECTION_NAME, collectionPrefix);
  }

  setLogger(logger: Logger): void {
    this.logger = logger;
  }

  async check(name: string): Promise<ExecutionInfo | undefined> {
    const job = await this.findOne({ name });
    return job?.executionInfo;
  }

  async define(job: JobDefinition): Promise<void> {
    const { name, schedule, concurrency, maxRunning } = job;

    this.logger?.debug('define job', {
      name,
      concurrency,
      ...schedule,
      maxRunning,
    });

    // Atomic thanks to the unique index on name. If two instances concurrently insert the same new job, the database
    // retries the losing upsert as an update (MongoDB >= 4.2 does this for equality filters on a unique index).
    await this.collection.updateOne(
      { name },
      { $set: toJobDefinition(job) },
      { upsert: true },
    );
  }

  private async keepLatest(name: string): Promise<void> {
    const jobs = await this.collection
      .find({ name })
      .sort({ _id: 1 })
      .toArray();
    const latest = findLatest(jobs);
    if (jobs.length < 2 || !latest) return;

    this.logger?.debug('duplicate job, keep latest only', {
      name,
      count: jobs.length,
    });

    jobs.splice(jobs.indexOf(latest), 1);
    await this.delete({ _id: { $in: jobs.map(({ _id }) => _id) } });
  }

  async list(): Promise<MomoJobStatus[]> {
    const jobs = await this.find();

    return jobs.map((job) => ({
      ...toMomoJobStatus(job),
      executionInfo: job.executionInfo,
    }));
  }

  async updateJob(name: string, update: Partial<JobEntity>): Promise<void> {
    await this.updateOne({ name }, { $set: update });
  }

  async createIndex(): Promise<void> {
    await this.migrateToUniqueJobNameIndex();
    await this.collection.createIndex(
      { name: 1 },
      { name: JOB_NAME_INDEX, unique: true },
    );
    await this.collection.createIndex(
      { scheduleId: 1 },
      { name: 'schedule_id_index' },
    );
  }

  /**
   * Older versions of momo did not enforce unique job names, so there might be duplicate jobs that would prevent
   * creating the unique index. Keeps only the latest job of each name and drops the legacy non-unique index.
   */
  private async migrateToUniqueJobNameIndex(): Promise<void> {
    const duplicates = await this.collection
      .aggregate<{ _id: string }>([
        { $group: { _id: '$name', count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
      ])
      .toArray();
    for (const { _id: name } of duplicates) {
      await this.keepLatest(name);
    }

    try {
      await this.collection.dropIndex(LEGACY_JOB_NAME_INDEX);
      this.logger?.debug('dropped legacy job name index', {
        index: LEGACY_JOB_NAME_INDEX,
      });
    } catch (error) {
      const alreadyGone =
        error instanceof MongoServerError &&
        (error.code === indexNotFoundErrorCode ||
          error.code === namespaceNotFoundErrorCode);
      if (!alreadyGone) {
        throw error;
      }
    }
  }
}
