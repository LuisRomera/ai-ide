// Runs before Chrome's developer tools, inside their frame.

// Browsers only have this with https or on the same machine, and the tools need it.
crypto.randomUUID ??= () => '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16));

// While the IDE debugs the page, the tools must not stop at its breakpoints as well: with both
// handling the same stop, going on from one of them stops again a line later.
{
  const Real = WebSocket;
  const sockets = new Set();
  let skip = false;
  let id = 1_000_000_000;
  const tell = (socket, sessionId) => Real.prototype.send.call(socket, JSON.stringify({ id: id++, method: 'Debugger.setSkipAllPauses', params: { skip }, sessionId }));
  window.WebSocket = class extends Real {
    debugged = new Set();
    constructor(...args) {
      super(...args);
      sockets.add(this);
      this.addEventListener('close', () => sockets.delete(this));
      // The tools did not ask for these answers.
      this.addEventListener('message', (e) => { if (typeof e.data === 'string' && /^\{"id":1\d{9}\b/.test(e.data)) e.stopImmediatePropagation(); });
    }
    send(data) {
      super.send(data);
      if (typeof data !== 'string' || !data.includes('"Debugger.enable"')) return;
      const { sessionId } = JSON.parse(data);
      this.debugged.add(sessionId);
      if (skip) tell(this, sessionId);
    }
  };
  window.ideIsDebugging = (on) => {
    if (on === skip) return;
    skip = on;
    for (const s of sockets) if (s.readyState === Real.OPEN) for (const sessionId of s.debugged) tell(s, sessionId);
  };
}
