/** Connection state for the board WebSocket (drives the reconnecting badge). */

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting';

export class ConnectionController {
  private state: ConnectionState = 'connecting';
  private readonly listeners = new Set<(state: ConnectionState) => void>();

  get current(): ConnectionState {
    return this.state;
  }

  set(state: ConnectionState): void {
    if (state === this.state) return;
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }

  /** Subscribe to changes; invoked immediately with the current state. */
  subscribe(listener: (state: ConnectionState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
