import { MomoErrorType } from '../logging/error/MomoErrorType.js';
import type { Logger } from '../logging/Logger.js';
import type { SchedulesRepository } from '../repository/SchedulesRepository.js';
import { setSafeInterval } from '../timeout/safeTimeouts.js';

const errorMessage = 'Pinging or cleaning the Schedules repository failed';

export class SchedulePing {
  private handle?: NodeJS.Timeout;
  /** the currently running check; checks never run concurrently */
  private inFlight?: Promise<void>;
  /** jobs were (possibly partially) started and have to be stopped if this schedule loses its active state */
  private jobsRunning = false;
  /** jobs have to be (re)started as soon as this schedule is active */
  private startPending = true;

  constructor(
    private readonly schedulesRepository: SchedulesRepository,
    private readonly logger: Logger,
    private readonly interval: number,
    private readonly startAllJobs: () => Promise<void>,
    private readonly stopAllJobs: () => Promise<void>,
    private readonly maxPingAttempts: number = 1,
    private readonly retryIntervalMs: number = 500,
  ) {}

  /**
   * Starts pinging. If this schedule is (or becomes) active, all jobs are (re)started.
   * Calling start again while pinging restarts all jobs, e.g. to pick up newly defined jobs.
   */
  async start(): Promise<void> {
    this.startPending = true;
    await this.runCheck();

    this.handle ??= setSafeInterval(
      async () => {
        // skip this ping if the previous one is still running (e.g. slow job start or retries)
        if (this.inFlight === undefined) {
          await this.runCheck();
        }
      },
      this.interval,
      this.logger,
      errorMessage,
    );
  }

  /**
   * Stops pinging, waits for a running check to finish, stops all jobs and removes this schedule from the database.
   */
  async stop(): Promise<void> {
    if (this.handle) {
      this.logger.debug(
        'stop SchedulePing',
        this.schedulesRepository.getLogData(),
      );
      clearInterval(this.handle);
      this.handle = undefined;
    }

    // a check that is still running could otherwise start jobs or re-insert the schedule after it was deleted
    while (this.inFlight) {
      await this.inFlight;
    }

    if (this.jobsRunning) {
      this.jobsRunning = false;
      await this.stopAllJobs();
    }
    this.startPending = true;

    await this.schedulesRepository.deleteOne();
  }

  /**
   * Jobs were stopped from outside (Schedule.stop): do not restart them automatically until start() is called again.
   */
  jobsStoppedManually(): void {
    this.jobsRunning = false;
    this.startPending = false;
  }

  private async runCheck(): Promise<void> {
    while (this.inFlight) {
      await this.inFlight;
    }

    const check = this.checkActiveScheduleWithRetries().catch((e) => {
      this.logger.error(
        errorMessage,
        MomoErrorType.internal,
        this.schedulesRepository.getLogData(),
        e,
      );
    });
    this.inFlight = check;
    try {
      await check;
    } finally {
      this.inFlight = undefined;
    }
  }

  private async checkActiveScheduleWithRetries(): Promise<void> {
    for (let attempt = 0; attempt < this.maxPingAttempts; attempt++) {
      try {
        return await this.checkActiveSchedule();
      } catch (error) {
        if (attempt >= this.maxPingAttempts - 1) throw error;

        this.logger.debug(
          `${errorMessage} after ${attempt} attempt. Retrying in ${this.retryIntervalMs} ms.`,
        );
        await new Promise((r) => setTimeout(r, this.retryIntervalMs));
      }
    }
  }

  private async checkActiveSchedule(): Promise<void> {
    const active = await this.schedulesRepository.setActiveSchedule();
    if (!active) {
      if (this.jobsRunning) {
        this.logger.debug(
          'This schedule is no longer active, stopping all jobs',
          this.schedulesRepository.getLogData(),
        );
        this.jobsRunning = false;
        this.startPending = true;
        await this.stopAllJobs();
      }
      return;
    }

    this.logger.debug(
      'This schedule is active',
      this.schedulesRepository.getLogData(),
    );

    if (!this.startPending) {
      return;
    }

    this.logger.debug(
      'This schedule just turned active',
      this.schedulesRepository.getLogData(),
    );
    this.jobsRunning = true;
    // if starting fails, startPending stays true and starting is retried with the next ping
    await this.startAllJobs();
    this.startPending = false;
    this.logger.debug(
      'Finished starting scheduled jobs',
      this.schedulesRepository.getLogData(),
    );
  }
}
