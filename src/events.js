'use strict';

/**
 * In-process event bus.
 * Every event gets a monotonic sequence number so both SSE clients and the
 * long-polling CLI can resume without gaps.
 *
 *   bus.publish(kind, audience, data)
 *     kind      'dm' | 'thread' | 'reply' | 'vote' | 'presence'
 *     audience  null  -> broadcast to everyone
 *               [uid] -> only these users see it
 */
class Bus {
  constructor(limit = 2000) {
    this.limit = limit;
    this.seq = 0;
    this.buffer = [];
    this.clients = new Set();
  }

  publish(kind, audience, data) {
    data = data == null ? {} : data;
    const event = {
      seq: ++this.seq,
      kind,
      ts: Date.now(),
      audience: audience == null ? null : audience,
      data,
    };

    this.buffer.push(event);
    if (this.buffer.length > this.limit) this.buffer.shift();

    for (const client of this.clients) {
      if (event.audience && !event.audience.includes(client.userId)) continue;
      client.send(event);
    }
    return event;
  }

  /** Events visible to `userId` with a sequence greater than `since`. */
  since(since, userId) {
    const out = [];
    for (const e of this.buffer) {
      if (e.seq <= since) continue;
      if (e.audience && !e.audience.includes(userId)) continue;
      out.push(e);
    }
    return out;
  }

  addClient(res, userId) {
    const client = {
      userId,
      send(event) {
        try {
          res.write(`id: ${event.seq}\n`);
          res.write(`event: ${event.kind}\n`);
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        } catch {
          /* client vanished; cleanup happens on 'close' */
        }
      },
    };
    this.clients.add(client);
    res.on('close', () => {
      this.clients.delete(client);
    });
    return client;
  }

  /** Anyone with an open event stream counts as online right now. */
  isOnline(userId) {
    for (const client of this.clients) if (client.userId === userId) return true;
    return false;
  }

  onlineUserIds() {
    const ids = new Set();
    for (const client of this.clients) ids.add(client.userId);
    return ids;
  }
}

module.exports = new Bus();
