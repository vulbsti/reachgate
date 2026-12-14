// Real-world async UI/client state handler (T3 Code PR #48541 pattern):
//   1. User requests earlier conversation history for cursor A (Request A starts).
//   2. Reconnect updates cursor to B; user requests earlier messages for cursor B (Request B starts).
//   3. Two subtle bugs in the old handler:
//      • If stale Request A fails while B is still running -> clears loading -> button re-enables early!
//      • If current Request B fails first, then stale Request A fails -> erases B's error!

export class BuggyHistoryLoader {
  constructor(fetchPage) {
    this.state = { cursor: 'A', loading: false, error: null };
    this.fetchPage = fetchPage;
  }

  reconnect(nextCursor) {
    this.state = { cursor: nextCursor, loading: false, error: null };
  }

  async loadEarlier(cursor) {
    this.state = { cursor, loading: true, error: null };
    const res = await this.fetchPage(cursor);
    if (res.error) {
      this.state = { ...this.state, loading: false, error: cursor === this.state.cursor ? res.error : null };
    } else {
      this.state = { ...this.state, loading: false, error: null };
    }
  }

  view() {
    if (this.state.loading) return 'busy';
    if (this.state.error) return 'error';
    return 'idle';
  }
}

export class FixedHistoryLoader {
  constructor(fetchPage) {
    this.state = { cursor: 'A', loading: false, error: null };
    this.latestRequestId = 0;
    this.fetchPage = fetchPage;
  }

  reconnect(nextCursor) {
    this.latestRequestId++;
    this.state = { cursor: nextCursor, loading: false, error: null };
  }

  async loadEarlier(cursor) {
    const reqId = ++this.latestRequestId;
    this.state = { cursor, loading: true, error: null };
    const res = await this.fetchPage(cursor);
    if (reqId !== this.latestRequestId) return;
    this.state = { ...this.state, loading: false, error: res.error ?? null };
  }

  view() {
    if (this.state.loading) return 'busy';
    if (this.state.error) return 'error';
    return 'idle';
  }
}
