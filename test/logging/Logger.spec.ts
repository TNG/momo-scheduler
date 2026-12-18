import EventEmitter from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { MomoErrorType } from '../../src/index.js';
import { error } from '../../src/logging/Logger.js';
import type { MomoEvents } from '../../src/logging/MomoEvents.js';
import type { TypedEmitter } from '../../src/logging/TypedEmitter.js';

describe('Logger', () => {
  function createEmitter(): TypedEmitter<MomoEvents> {
    return new EventEmitter() as TypedEmitter<MomoEvents>;
  }

  it('prints errors to the console instead of throwing when no error listener is registered', () => {
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const emitter = createEmitter();
    const cause = new Error('boom');

    expect(() =>
      error.call(
        emitter,
        'job failed',
        MomoErrorType.executeJob,
        { name: 'job' },
        cause,
      ),
    ).not.toThrow();

    expect(consoleError).toHaveBeenCalledWith(
      `[momo] ${MomoErrorType.executeJob}: job failed`,
      { name: 'job' },
      cause,
    );
    consoleError.mockRestore();
  });

  it('omits missing data and error from the console output', () => {
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    error.call(createEmitter(), 'job failed', MomoErrorType.executeJob);

    expect(consoleError).toHaveBeenCalledWith(
      `[momo] ${MomoErrorType.executeJob}: job failed`,
    );
    consoleError.mockRestore();
  });

  it('emits errors to registered error listeners', () => {
    const emitter = createEmitter();
    const consoleError = vi.spyOn(console, 'error');
    const listener = vi.fn();
    emitter.on('error', listener);
    const cause = new Error('boom');

    error.call(
      emitter,
      'job failed',
      MomoErrorType.executeJob,
      { name: 'job' },
      cause,
    );

    expect(listener).toHaveBeenCalledWith({
      message: 'job failed',
      type: MomoErrorType.executeJob,
      data: { name: 'job' },
      error: cause,
    });
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
