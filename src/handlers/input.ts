import { ensureAttached, send } from "../cdp";
import { humanKeyEvent, humanMouseEvent } from "../compute/input";
import { LIMITS, M, type Emit, type Handlers } from "../protocol";

type Work = () => Promise<unknown>;
type Job = { work: Work; streamId?: string };
type InputQueue = { tail: Promise<void>; generation: number; pendingMove?: Job };

/** streamOf: the streamId Lair got for this tab's current screencast, if any (PROTOCOL 2.6 input.failed). */
export function input(emit: Emit, streamOf: (tabId: number) => string | undefined) {
  const queues = new Map<number, InputQueue>();
  let generation = 0;

  function enqueue(id: number, work: Work, move = false) {
    const queue: InputQueue = queues.get(id) ?? { tail: Promise.resolve(), generation: 0 };
    // The stream is the one Lair had when this input came (a merged move takes the newest move's).
    const streamId = streamOf(id);
    if (move && queue.pendingMove) {
      queue.pendingMove.work = work;
      queue.pendingMove.streamId = streamId;
      return;
    }
    const job: Job = { work, streamId };
    queue.pendingMove = move ? job : undefined;
    const globalGeneration = generation;
    const tabGeneration = queue.generation;
    const current = () => generation === globalGeneration && queue.generation === tabGeneration;
    const task = queue.tail.then(async () => {
      if (!current()) return;
      if (queue.pendingMove === job) queue.pendingMove = undefined;
      await ensureAttached(id, () => !current());
      if (current()) await job.work();
    }).catch(error => {
      if (!current()) return;
      console.warn(String(error).slice(0, LIMITS.errorTextMaxChars));
      // PROTOCOL 2.6 input.failed: one event per failure; the input queued behind it is dropped, later input is tried again.
      cancelTab(id);
      if (job.streamId !== undefined) emit(M.inputFailed, { tabId: id, streamId: job.streamId });
    });
    queue.tail = task;
    queues.set(id, queue);
    void task.then(() => { if (queue.tail === task) queues.delete(id); });
  }

  function cancelTab(id: number) {
    const queue = queues.get(id);
    if (!queue) return;
    queue.generation++;
    queue.pendingMove = undefined;
  }
  function cancelAll() {
    generation++;
    for (const queue of queues.values()) queue.pendingMove = undefined;
  }

  const events: Handlers["events"] = {
    [M.inputMouse]: p => enqueue(p.tabId, () => send(p.tabId, "Input.dispatchMouseEvent", humanMouseEvent(p)), p.kind === "move"),
    [M.inputKey]: p => enqueue(p.tabId, () => send(p.tabId, "Input.dispatchKeyEvent", humanKeyEvent(p))),
    [M.inputText]: p => enqueue(p.tabId, () => send(p.tabId, "Input.insertText", { text: p.text })),
  };
  return { events, cancelTab, cancelAll };
}
