/**
 * Ephemeral board presence, fed by `PRESENCE` roster frames.
 *
 * Mirrors `ToolController`: the imperative socket layer pushes updates and the
 * React UI chrome subscribes.
 */

import type { Participant } from './protocol';

export class PresenceController {
  private participants: Participant[] = [];
  private readonly listeners = new Set<(participants: Participant[]) => void>();

  get current(): Participant[] {
    return this.participants;
  }

  set(participants: Participant[]): void {
    this.participants = participants;
    for (const listener of this.listeners) listener(participants);
  }

  /** Subscribe to changes; invoked immediately with the current roster. */
  subscribe(listener: (participants: Participant[]) => void): () => void {
    this.listeners.add(listener);
    listener(this.participants);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
