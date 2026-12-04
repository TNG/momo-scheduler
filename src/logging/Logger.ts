import type { MomoErrorType } from './error/MomoErrorType.js';
import type { MomoEventData, MomoEvents } from './MomoEvents.js';
import type { TypedEmitter } from './TypedEmitter.js';

export interface Logger {
  debug: (message: string, data?: MomoEventData) => void;
  error: (
    message: string,
    type: MomoErrorType,
    data?: MomoEventData,
    error?: unknown,
  ) => void;
}

export function debug(
  this: TypedEmitter<MomoEvents>,
  message: string,
  data?: MomoEventData,
): void {
  this.emit('debug', { message, data });
}

export function error(
  this: TypedEmitter<MomoEvents>,
  message: string,
  type: MomoErrorType,
  data?: MomoEventData,
  error?: unknown,
): void {
  if (this.listenerCount('error') === 0) {
    console.error(
      `[momo] ${type}: ${message}`,
      ...[data, error].filter((arg) => arg !== undefined),
    );
    return;
  }
  this.emit('error', { message, type, data, error });
}
