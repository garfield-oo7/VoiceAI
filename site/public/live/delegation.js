// One collector per backend response. The outer delegation ID is optional on typed requests.
export class LiveDelegation {
  constructor({ execute, send, respond, changed, usage, sources, error }) {
    Object.assign(this, { execute, send, respond, changed, usage, sources, error });
    this.jobs = new Map();
    this.delegations = new Map();
    this.finished = new Set();
    this.itemResponses = new Map();
    this.awaiting = new Set();
    this.revision = 0;
  }

  get busy() { return this.jobs.size > 0 || this.awaiting.size > 0; }

  request() {
    const id = this.respond();
    if (id) this.awaiting.add(id);
  }

  handle(outer) {
    if (outer.type === "error") {
      this.awaiting.delete(outer.error?.client_event_id ?? outer.client_event_id);
      return;
    }
    const delegation = outer.delegation;
    if (outer.type === "session.delegation.created" && delegation?.response_id && !this.finished.has(delegation.response_id)) {
      this.delegations.set(delegation.id, delegation.response_id);
      this.job(delegation.response_id);
      return;
    }
    const e = outer.event;
    if (outer.type !== "response.event" || !e) return;
    const itemId = e.item?.id ?? e.item_id;
    const id = e.response?.id ?? e.response_id ?? this.itemResponses.get(itemId) ?? this.delegations.get(outer.delegation_id);
    if (!id || this.finished.has(id)) return;
    if (outer.delegation_id) this.delegations.set(outer.delegation_id, id);
    if (itemId) this.itemResponses.set(itemId, id);
    const job = this.job(id);
    if (e.type === "response.created") {
      this.awaiting.delete(this.awaiting.values().next().value);
    } else if (e.type === "response.output_item.done") {
      const item = e.item;
      if (item?.type !== "function_call" || !item.call_id || job.calls.has(item.call_id)) return;
      const task = { abort: new AbortController() };
      job.calls.set(item.call_id, task);
      if (job.revision !== this.revision) task.abort.abort();
      Promise.resolve().then(() => task.abort.signal.aborted ? null : this.execute(task, item)).then(result => {
        task.result = task.abort.signal.aborted ? { error: "cancelled" } : result;
      }, () => { task.result = { error: "Tool failed" }; }).finally(() => this.flush(job));
    } else if (e.type === "response.completed") {
      if (job.complete) return;
      job.complete = true;
      this.usage(id, e.response.usage);
      this.flush(job);
    } else if (e.type === "response.failed" || e.type === "response.incomplete") {
      this.finish(job);
      this.error("Sidekick couldn't finish the delegated request.");
    }
  }

  job(id) {
    if (!this.jobs.has(id)) this.jobs.set(id, { id, calls: new Map(), revision: this.revision });
    return this.jobs.get(id);
  }

  flush(job) {
    if (!this.jobs.has(job.id) || !job.complete) return;
    if ([...job.calls.values()].some(task => !task.result)) return;
    for (const [call_id, task] of job.calls) {
      this.send({ type: "response.item.create", event_id: crypto.randomUUID(), item: {
        type: "function_call_output", call_id, output: JSON.stringify(task.result),
      } });
      if (task.sources && !task.abort.signal.aborted) this.sources(task.sources);
    }
    this.finish(job);
    if (job.calls.size) this.request();
    this.changed();
  }

  finish(job) {
    this.jobs.delete(job.id);
    this.finished.add(job.id);
    for (const task of job.calls.values()) task.abort.abort();
  }

  cancel() {
    this.revision++;
    for (const job of this.jobs.values()) {
      for (const task of job.calls.values()) {
        task.abort.abort();
        task.result = { error: "cancelled" };
      }
      this.flush(job);
    }
  }

  dispose() {
    for (const job of this.jobs.values()) this.finish(job);
    this.awaiting.clear();
  }
}
